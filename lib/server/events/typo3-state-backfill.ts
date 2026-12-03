/**
 * Nachbearbeitung der Altzeilen zu deleted/hidden (Fix 2026-12-03, Migration
 * 20261203000001_events_typo3_state.sql).
 *
 * Bis zum Fix hat der Nachtimport `deleted` und `hidden` im Export ignoriert
 * und solche Datensätze als normale Events angelegt. Die Migration setzt alle
 * Bestandszeilen auf 'active'. Diese Logik spielt die archivierten Exporte
 * (`event_news_grouped-*.json.gz` auf der Box) in zeitlicher Reihenfolge so
 * durch, wie es der reparierte Nachtimport getan hätte, und plant für jede
 * bekannte Zeile den Status, den sie heute hätte:
 *
 *   - Maßgeblich ist je uid die LETZTE Sichtung. Zurückgezogene Datensätze
 *     zählen immer, sichtbare nur mit Startzeit (ohne verwirft sie auch der
 *     Nachtimport, holt also nichts zurück). Innerhalb eines Exports gilt wie
 *     im Adapter das erste Vorkommen.
 *   - Markiert wird nur, was der Nachtimport auch markiert hätte: eine
 *     bestehende Zeile, deren letzte Sichtung deleted oder hidden ist.
 *     Angelegt oder gelöscht wird nichts.
 *   - Wächter: Hat ein späterer Import die Zeile noch angefasst (`synced_at`
 *     mehr als `graceHours` nach dem Beleg), ist der Beleg vermutlich überholt,
 *     etwa durch einen Dump, der das Event sichtbar geliefert hat, oder weil
 *     ein Archiv fehlt. Solche Zeilen bleiben stehen und kommen in den Bericht;
 *     `force` markiert sie trotzdem.
 *
 * Reine Logik, ohne Datenbank und Dateisystem. Das Lesen der Archive und das
 * Anwenden übernimmt scripts/backfill-events-typo3-state.ts.
 */
import {
  parseEventNewsGrouped,
  type EventNewsGroupedExport,
} from '@/lib/server/ingest/adapters/typo3-events-json';
import type { Typo3State, Typo3WithdrawnState } from '@/lib/shared/types';

/** Die zwölf Altzeilen (Befund 2026-11-26, Stand 2026-12-03): jeweils zuletzt
 *  im Feed als deleted oder hidden. Drei davon liegen in der Zukunft: 40501
 *  (03.12., bewertet), 40612 (10.12., bewertet) und 40706 (26.01.2027, im
 *  Pool). Das Skript vergleicht seinen Befund mit dieser Liste. */
export const LEGACY_WITHDRAWN_UIDS: readonly number[] = [
  40317, 40344, 40370, 40403, 40495, 40496, 40501, 40612, 40653, 40702, 40706, 40753,
];

/** Default für den Wächter: Export um 03:00, Nachtimport um 06:30 (Wien). */
export const DEFAULT_GRACE_HOURS = 24;

export interface ArchivedExport {
  /** Herkunft für den Bericht, z. B. der Dateiname. */
  label: string;
  json: unknown;
}

export interface Sighting {
  state: Typo3State;
  /** `meta.generated_at_timestamp` des Exports (Unix-Sekunden), falls vorhanden. */
  generatedAt: number | null;
  label: string;
  title: string;
}

export interface ReplayResult {
  /** Letzte Sichtung je uid. */
  last: Map<number, Sighting>;
  /** Die Exporte in der gezählten Reihenfolge. */
  order: { label: string; generatedAt: number | null }[];
  /** Anzahl verschiedener Exportzeitpunkte (Archive können doppelt sein). */
  distinctExports: number;
  warnings: string[];
}

/** Spielt die Exporte in zeitlicher Reihenfolge ab. Exporte ohne
 *  Zeitstempel zählen als die ältesten (sie können einen datierten Beleg nie
 *  überschreiben), bei gleichem Zeitstempel entscheidet der Name. */
export function replayArchives(archives: readonly ArchivedExport[]): ReplayResult {
  const parsed = archives.map((a) => {
    const p = parseEventNewsGrouped(a.json as EventNewsGroupedExport);
    const ts = p.generatedAtTimestamp;
    return { label: a.label, p, generatedAt: typeof ts === 'number' && Number.isFinite(ts) ? ts : null };
  });
  parsed.sort(
    (a, b) =>
      (a.generatedAt ?? -Infinity) - (b.generatedAt ?? -Infinity) || a.label.localeCompare(b.label),
  );

  const last = new Map<number, Sighting>();
  const warnings: string[] = [];
  for (const { label, p, generatedAt } of parsed) {
    if (generatedAt === null) {
      warnings.push(`${label}: kein generated_at_timestamp, zählt als ältester Export`);
    }
    if (p.unreadableFlags.length > 0) {
      warnings.push(
        `${label}: deleted/hidden nicht lesbar, als sichtbar gezählt: uid ${p.unreadableFlags.join(', ')}`,
      );
    }
    for (const e of p.events) {
      last.set(e.webdbUid, { state: 'active', generatedAt, label, title: e.title });
    }
    for (const w of p.withdrawn) {
      last.set(w.webdbUid, { state: w.state, generatedAt, label, title: w.title });
    }
  }
  return {
    last,
    order: parsed.map(({ label, generatedAt }) => ({ label, generatedAt })),
    distinctExports: new Set(parsed.map((x) => x.generatedAt ?? `?${x.label}`)).size,
    warnings,
  };
}

/** Eine Zeile aus `events`, wie das Skript sie lädt. */
export interface BackfillRow {
  uid: number;
  state: Typo3State;
  /** `synced_at` als Unix-Sekunden. */
  syncedAt: number | null;
  eventAt: string;
  title: string;
  score: number | null;
  decision: string;
}

export type BackfillAction =
  /** wird markiert */
  | 'mark'
  /** trotz Wächter markiert (`force`) */
  | 'force'
  /** steht schon so in der DB */
  | 'already'
  /** Wächter: nach dem Beleg noch importiert, bleibt stehen */
  | 'synced_later'
  /** Beleg ohne Exportzeit, der Wächter kann nicht prüfen; bleibt stehen */
  | 'no_timestamp'
  /** Beleg, aber keine Zeile: der Nachtimport hätte sie gar nicht angelegt */
  | 'not_in_db'
  /** DB markiert, letzte Sichtung im Archiv aber sichtbar: nur melden */
  | 'archive_active'
  /** ausdrücklich verlangt (`only`), aber im Archiv zuletzt sichtbar oder nie gesehen */
  | 'no_evidence';

export interface BackfillEntry {
  uid: number;
  action: BackfillAction;
  /** Zielstatus bei mark/force/already. */
  target?: Typo3WithdrawnState;
  evidence?: Sighting;
  row?: BackfillRow;
}

export interface BackfillOptions {
  graceHours?: number;
  /** uids, die trotz Wächter markiert werden. */
  force?: ReadonlySet<number>;
  /** Nur diese uids betrachten. */
  only?: ReadonlySet<number>;
}

const WRITES: ReadonlySet<BackfillAction> = new Set(['mark', 'force']);

/** uids, zu denen das Skript Zeilen laden muss: alle mit zurückgezogener
 *  letzter Sichtung, dazu die ausdrücklich verlangten. Markierte Zeilen lädt
 *  das Skript zusätzlich über den Status (siehe 'archive_active'). */
export function candidateUids(last: ReadonlyMap<number, Sighting>, only?: ReadonlySet<number>): number[] {
  const uids = new Set<number>(only ?? []);
  if (!only) for (const [uid, s] of last) if (s.state !== 'active') uids.add(uid);
  return [...uids].sort((a, b) => a - b);
}

export function planBackfill(
  last: ReadonlyMap<number, Sighting>,
  rows: readonly BackfillRow[],
  { graceHours = DEFAULT_GRACE_HOURS, force = new Set(), only }: BackfillOptions = {},
): BackfillEntry[] {
  const byUid = new Map(rows.map((r) => [r.uid, r]));
  const uids = new Set(candidateUids(last, only));
  if (!only) for (const r of rows) if (r.state !== 'active') uids.add(r.uid);

  const plan: BackfillEntry[] = [];
  for (const uid of [...uids].sort((a, b) => a - b)) {
    const evidence = last.get(uid);
    const row = byUid.get(uid);
    if (!evidence || evidence.state === 'active') {
      if (only?.has(uid)) plan.push({ uid, action: 'no_evidence', evidence, row });
      else if (row && row.state !== 'active') plan.push({ uid, action: 'archive_active', evidence, row });
      continue;
    }
    const target = evidence.state;
    if (!row) {
      plan.push({ uid, action: 'not_in_db', target, evidence });
      continue;
    }
    if (row.state === target) {
      plan.push({ uid, action: 'already', target, evidence, row });
      continue;
    }
    const guard: BackfillAction | null =
      evidence.generatedAt === null
        ? 'no_timestamp'
        : row.syncedAt !== null && row.syncedAt > evidence.generatedAt + graceHours * 3600
          ? 'synced_later'
          : null;
    const action: BackfillAction = !guard ? 'mark' : force.has(uid) ? 'force' : guard;
    plan.push({ uid, action, target, evidence, row });
  }
  return plan;
}

/** Die Einträge, die das Skript schreibt. */
export function writesOf(plan: readonly BackfillEntry[]): BackfillEntry[] {
  return plan.filter((e) => WRITES.has(e.action));
}

/** Befund gegen die erwartete Liste: was fehlt (weder markiert noch schon
 *  markiert) und was zusätzlich markiert würde. */
export function compareWithExpected(
  plan: readonly BackfillEntry[],
  expected: readonly number[] = LEGACY_WITHDRAWN_UIDS,
): { missing: number[]; extra: number[] } {
  const covered = new Set(
    plan.filter((e) => WRITES.has(e.action) || e.action === 'already').map((e) => e.uid),
  );
  const exp = new Set(expected);
  return {
    missing: expected.filter((u) => !covered.has(u)),
    extra: writesOf(plan)
      .map((e) => e.uid)
      .filter((u) => !exp.has(u)),
  };
}
