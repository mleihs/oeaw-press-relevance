#!/usr/bin/env tsx
// Nachbearbeitung zu deleted/hidden (Fix 2026-12-03): markiert die Altzeilen,
// die der Nachtimport vor dem Fix als normale Events angelegt hat, anhand der
// archivierten Exporte. Was markiert wird und warum: lib/server/events/
// typo3-state-backfill.ts. Erwartet sind zwölf uids (LEGACY_WITHDRAWN_UIDS).
//
// Für --apply muss Migration 20261203000001_events_typo3_state.sql angewandt
// sein. Der Trockenlauf geht auch vorher: er rechnet dann mit dem Stand direkt
// nach der Migration, in dem jede Zeile 'active' ist.
//
// Archive holen (auf der Box nur lesen), in ein eigenes, leeres Verzeichnis:
//   mkdir ~/oeaw-exports-archiv
//   ssh metaspots 'cd /data/coolify/backups/oeaw-exports && tar cf - event_news_grouped-*.json.gz' \
//     | tar xf - -C ~/oeaw-exports-archiv
//
// Usage:
//   npx tsx scripts/backfill-events-typo3-state.ts --archives=<dir>             # Trockenlauf, lokal
//   npm run db:tunnel                                                          # zweites Terminal
//   PROD_DB_TUNNEL=1 npx tsx scripts/backfill-events-typo3-state.ts --target=prod --archives=<dir>
//       # Trockenlauf gegen Prod: READ-ONLY-Transaktion, schreibt nichts
//   PROD_DB_TUNNEL=1 npx tsx scripts/backfill-events-typo3-state.ts --target=prod --archives=<dir> --apply
//       # anwenden: zeigt den Plan, fragt nach, schreibt genau diesen Plan
//
// Flags:
//   --archives=<dir>   Verzeichnis mit event_news_grouped-*.json[.gz] (Pflicht)
//   --apply            schreiben; ohne läuft alles in einer READ-ONLY-Transaktion
//   --uids=a,b,…       nur diese uids betrachten (nötig für uids außerhalb der zwölf)
//   --force=a,b,…      diese uids trotz Wächter markieren
//   --grace-hours=N    Toleranz des Wächters in Stunden (Default 24)
//   --yes              Prod-Rückfrage überspringen
//
// Sicherungen beim Anwenden:
//   - Erst der Plan (lesend), dann die Rückfrage, dann eine Transaktion, die
//     die Zeilen sperrt (FOR UPDATE, lock_timeout 5 s), den Plan neu rechnet
//     und abbricht, wenn er vom gezeigten abweicht.
//   - uids außerhalb der zwölf erwarteten nur, wenn --uids sie nennt.
//   - synced_at bleibt, wie es ist: das hier ist kein Import, MAX(synced_at)
//     zeigt weiter den letzten echten Lauf.
//   - Kontrolle vor dem Commit: keine markierte uid mehr im Pool.
//
// Rückgängig (die markierten uids stehen in der Ausgabe):
//   UPDATE events SET typo3_state = 'active' WHERE webdb_uid IN (…);

import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { inArray, ne, or, sql } from 'drizzle-orm';
import type { Typo3State } from '@/lib/shared/types';
import type {
  ArchivedExport,
  BackfillAction,
  BackfillEntry,
  BackfillRow,
  ReplayResult,
} from '@/lib/server/events/typo3-state-backfill';
// Gemeinsame Präambel: Flags → .env.local → Sentry → DATABASE_URL-Override.
import {
  bootstrapScript,
  redactedDatabaseUrl,
  captureScriptError,
  flushAndExit,
} from './lib/bootstrap';

const SCRIPT = 'backfill-events-typo3-state';
const { target, flags, confirmProd } = bootstrapScript(SCRIPT);

const flagValue = (name: string): string | undefined =>
  flags.find((f) => f.startsWith(`${name}=`))?.slice(name.length + 1);

function uidList(name: string): Set<number> | undefined {
  const raw = flagValue(name);
  if (raw === undefined) return undefined;
  const uids = raw.split(',').map((s) => s.trim()).filter(Boolean).map(Number);
  const bad = uids.filter((u) => !Number.isSafeInteger(u) || u <= 0);
  if (bad.length > 0 || uids.length === 0) throw new Error(`${name}: ungültige uid-Liste "${raw}"`);
  return new Set(uids);
}

const apply = flags.includes('--apply');

const log = (msg = '') => console.log(msg ? `[${SCRIPT}] ${msg}` : '');

const ARCHIVE_FILE = /^event_news_grouped-.+\.json(?:\.gz)?$/;

/** Liest alle Archive. Unlesbare Dateien (etwa eine gespeicherte 403-Seite)
 *  tragen keinen Beleg; sie werden übersprungen und gemeldet. */
function readArchives(dir: string): { archives: ArchivedExport[]; unreadable: string[] } {
  const files = readdirSync(dir).filter((f) => ARCHIVE_FILE.test(f)).sort();
  const archives: ArchivedExport[] = [];
  const unreadable: string[] = [];
  for (const f of files) {
    try {
      const buf = readFileSync(join(dir, f));
      const text = (f.endsWith('.gz') ? gunzipSync(buf) : buf).toString('utf8');
      archives.push({ label: f, json: JSON.parse(text) as unknown });
    } catch (err) {
      unreadable.push(`${f} (${err instanceof Error ? err.message.split('\n')[0] : String(err)})`);
    }
  }
  return { archives, unreadable };
}

const VIENNA = new Intl.DateTimeFormat('de-AT', {
  timeZone: 'Europe/Vienna',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});
const fmt = (sec: number | null) => (sec === null ? 'ohne Zeit' : VIENNA.format(new Date(sec * 1000)));

const ACTION_LABEL: Record<BackfillAction, string> = {
  mark: 'markieren',
  force: 'markieren (--force)',
  already: 'schon markiert',
  synced_later: 'bleibt: nach dem Beleg noch importiert',
  no_timestamp: 'bleibt: Beleg ohne Exportzeit',
  not_in_db: 'nicht in der DB',
  archive_active: 'nur Hinweis: DB markiert, Archiv zuletzt sichtbar',
  no_evidence: 'bleibt: kein Beleg im Archiv',
};

function printEntry(e: BackfillEntry): void {
  const writes = e.action === 'mark' || e.action === 'force';
  log(`  ${e.uid}  ${ACTION_LABEL[e.action]}${writes ? ` → ${e.target}` : ''}`);
  if (e.row) {
    log(
      `      DB: ${e.row.state} · Termin ${e.row.eventAt} · Score ${e.row.score ?? '—'} · ${e.row.decision}` +
        ` · synced_at ${fmt(e.row.syncedAt)}`,
    );
  }
  if (e.evidence) {
    log(`      Archiv zuletzt: ${e.evidence.state}, Export ${fmt(e.evidence.generatedAt)} (${e.evidence.label})`);
  }
  const title = (e.row?.title ?? e.evidence?.title ?? '').trim();
  if (title) log(`      „${title.length > 90 ? `${title.slice(0, 89)}…` : title}“`);
}

function printReplay(r: ReplayResult, unreadable: string[]): void {
  const dated = r.order.filter((o) => o.generatedAt !== null);
  log(
    `${r.order.length} Archive, ${r.distinctExports} verschiedene Exporte` +
      (dated.length > 0
        ? `, ${fmt(dated[0].generatedAt)} bis ${fmt(dated[dated.length - 1].generatedAt)}`
        : ''),
  );
  const withdrawn = [...r.last.values()].filter((s) => s.state !== 'active').length;
  log(`${r.last.size} uids gesehen, davon ${withdrawn} zuletzt deleted oder hidden`);
  for (const u of unreadable) log(`Warnung: Archiv nicht lesbar, übersprungen: ${u}`);
  for (const w of r.warnings) log(`Warnung: ${w}`);
}

async function main(): Promise<void> {
  const archivesDir = flagValue('--archives');
  const only = uidList('--uids');
  const force = uidList('--force') ?? new Set<number>();
  const graceHours = Number(flagValue('--grace-hours') ?? 24);
  if (!archivesDir) throw new Error('--archives=<dir> fehlt (Verzeichnis mit event_news_grouped-*.json.gz)');
  if (!Number.isFinite(graceHours) || graceHours < 0) throw new Error('--grace-hours: Zahl ≥ 0 erwartet');

  // Dynamisch NACH dem DATABASE_URL-Override (lib/server/db liest es beim Laden).
  const { db, events } = await import('@/lib/server/db');
  const { markWithdrawnEvents } = await import('@/lib/server/events/sync');
  const {
    LEGACY_WITHDRAWN_UIDS,
    candidateUids,
    compareWithExpected,
    planBackfill,
    replayArchives,
    writesOf,
  } = await import('@/lib/server/events/typo3-state-backfill');
  type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

  log(`target=${target} db=${redactedDatabaseUrl()} archives=${resolve(archivesDir)}`);
  log(apply ? 'Modus: anwenden (--apply)' : 'Modus: Trockenlauf (READ-ONLY-Transaktion)');

  const { archives, unreadable } = readArchives(archivesDir);
  if (archives.length === 0) throw new Error(`keine lesbaren event_news_grouped-*.json[.gz] in ${archivesDir}`);
  const replay = replayArchives(archives);
  printReplay(replay, unreadable);

  const uids = candidateUids(replay.last, only);
  const inUids = uids.length > 0 ? inArray(events.webdbUid, uids) : sql`false`;
  /** Gibt es die Spalte schon? Vor der Migration geht nur der Trockenlauf: er
   *  rechnet mit dem Stand direkt danach, in dem jede Zeile 'active' ist. */
  const hasStateColumn = async (tx: Tx): Promise<boolean> => {
    const [r] = await tx.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'events' AND column_name = 'typo3_state'`);
    return (r?.n ?? 0) > 0;
  };
  const loadRows = async (tx: Tx, lock: boolean, withState: boolean): Promise<BackfillRow[]> => {
    const q = tx
      .select({
        uid: events.webdbUid,
        state: withState ? events.typo3State : sql<string>`'active'`,
        syncedAt: sql<number | null>`extract(epoch from ${events.syncedAt})::float8`,
        eventAt: sql<string>`to_char(${events.eventAt} AT TIME ZONE 'Europe/Vienna', 'DD.MM.YYYY, HH24:MI')`,
        title: events.title,
        score: events.eventScore,
        decision: events.decision,
      })
      .from(events)
      // Ohne --uids auch alle schon markierten Zeilen, für den Abgleich mit dem Archiv.
      .where(only || !withState ? inUids : or(inUids, ne(events.typo3State, 'active')));
    const rows = lock ? await q.for('update') : await q;
    return rows.map((r) => ({ ...r, state: r.state as Typo3State }));
  };
  const planOf = (rows: BackfillRow[]) => planBackfill(replay.last, rows, { graceHours, force, only });
  const keyOf = (plan: BackfillEntry[]) =>
    writesOf(plan)
      .map((e) => `${e.uid}:${e.target}`)
      .join(',');

  // 1. Plan, lesend.
  const { plan, migrated } = await db.transaction(
    async (tx) => {
      const migrated = await hasStateColumn(tx);
      return { plan: planOf(await loadRows(tx, false, migrated)), migrated };
    },
    { accessMode: 'read only' },
  );
  if (!migrated) {
    log(
      'Hinweis: Spalte events.typo3_state fehlt, Migration 20261203000001 ist noch nicht angewandt. ' +
        'Der Trockenlauf rechnet mit dem Stand direkt danach: jede Zeile active.',
    );
  }
  log();
  log(`Plan (${plan.length} Einträge, Wächter-Toleranz ${graceHours} h):`);
  for (const e of plan) printEntry(e);

  const counts = new Map<BackfillAction, number>();
  for (const e of plan) counts.set(e.action, (counts.get(e.action) ?? 0) + 1);
  log();
  log(`Summe: ${[...counts].map(([a, n]) => `${ACTION_LABEL[a]} ${n}`).join(' · ') || 'nichts'}`);
  // Mit --uids nur gegen den verlangten Teil der Liste vergleichen.
  const expected = only ? LEGACY_WITHDRAWN_UIDS.filter((u) => only.has(u)) : LEGACY_WITHDRAWN_UIDS;
  const { missing, extra } = compareWithExpected(plan, expected);
  log(
    `Abgleich mit ${expected.length} erwarteten uids${only ? ' (Teil aus --uids)' : ''}: ` +
      (missing.length === 0 && extra.length === 0
        ? 'deckungsgleich'
        : [
            missing.length > 0 ? `nicht abgedeckt ${missing.join(', ')}` : '',
            extra.length > 0 ? `zusätzlich ${extra.join(', ')}` : '',
          ]
            .filter(Boolean)
            .join(' · ')),
  );

  const writes = writesOf(plan);
  if (!apply) {
    log();
    log(
      `Trockenlauf: nichts geschrieben. ${writes.length} uids würden markiert. ` +
        (migrated ? 'Anwenden mit --apply.' : 'Anwenden erst nach der Migration, dann mit --apply.'),
    );
    return;
  }
  if (!migrated) {
    throw new Error('Spalte events.typo3_state fehlt: erst die Migration 20261203000001 anwenden, dann --apply');
  }
  if (writes.length === 0) {
    log('Nichts zu markieren.');
    return;
  }
  if (extra.length > 0 && !only) {
    throw new Error(
      `uids außerhalb der erwarteten zwölf (${extra.join(', ')}): erst prüfen, dann ausdrücklich mit --uids nennen`,
    );
  }

  // 2. Rückfrage (nur Prod ohne --yes), 3. schreiben, was gezeigt wurde.
  await confirmProd(SCRIPT);
  const shown = keyOf(plan);
  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
    const now = planOf(await loadRows(tx, true, true));
    if (keyOf(now) !== shown) {
      throw new Error(`Plan hat sich seit der Anzeige geändert (${keyOf(now)} statt ${shown}); nichts geschrieben`);
    }
    const res = await markWithdrawnEvents(
      writesOf(now).map((e) => ({ webdbUid: e.uid, state: e.target!, title: e.row?.title ?? '' })),
      tx,
      { touchSyncedAt: false },
    );
    if (res.marked.length !== writes.length) {
      throw new Error(`erwartet ${writes.length} markiert, tatsächlich ${res.marked.length}; zurückgerollt`);
    }
    const marked = res.marked.map((w) => w.webdbUid);
    const stillInPool = await tx.execute<{ webdb_uid: number }>(
      sql`SELECT webdb_uid FROM event_rescore_pool WHERE webdb_uid = ANY(${sql.param(marked)}::int[])`,
    );
    if ([...stillInPool].length > 0) {
      throw new Error(`noch im Pool: ${[...stillInPool].map((r) => r.webdb_uid).join(', ')}; zurückgerollt`);
    }
    return res;
  });

  log();
  log(`Markiert: ${result.marked.map((w) => `${w.webdbUid} (${w.state})`).join(', ')}`);
  log(
    `Rückgängig: UPDATE events SET typo3_state = 'active' WHERE webdb_uid IN (${result.marked
      .map((w) => w.webdbUid)
      .join(', ')});`,
  );
}

main()
  .then(() => flushAndExit(0))
  .catch((err: unknown) => {
    console.error(`[${SCRIPT}] failed:`, err);
    captureScriptError(err);
    void flushAndExit(1);
  });
