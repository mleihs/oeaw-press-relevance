// Orchestrator for POST /api/events/sync. Pulls upcoming events from WEBDB
// via the typo3-events adapter and UPSERTs into the local Postgres mirror,
// keeping the maintainer-state columns (decision, decided_at, flag_notes,
// created_at) untouched on update — that's the contract that lets the
// sync run as often as the maintainer wants without losing triage.
//
// No repo (`lib/server/repos/events.ts`) yet: per repos/README.md a method
// belongs in a repo only when ≥2 call sites reference the same query shape.
// The two `db` writes below have one consumer each, so they stay inline
// here in the feature layer.

import { and, gte, inArray, ne, notInArray, sql, type SQL } from 'drizzle-orm';
import { db, events as eventsTable } from '@/lib/server/db';
import {
  fetchTypo3Events,
  normalizeTypo3Event,
  type NormalizedEvent,
} from '@/lib/server/ingest/adapters/typo3-events';
import type { WithdrawnEvent } from '@/lib/server/ingest/adapters/typo3-events-json';
import { fillMissingLocationsViaLlm } from './llm-extract-location';

export interface EventsSyncResult {
  imported: number;
  updated: number;
  pruned: number;
  skipped: number;
  llm_locations_filled: number;
  total_from_mysql: number;
  ms: number;
}

/** Caller-supplied config — the function itself no longer reads getEnv()
 *  so the same code path serves both the HTTP route (which resolves these
 *  from getEnv) and the CLI script (scripts/sync-events.ts, which loads
 *  values from .env.local + ~/.config/oeaw-press-release/prod-credentials
 *  depending on --target). Decoupling at the function boundary keeps the
 *  CLI from triggering the app's full env validator. */
export interface SyncOptions {
  /** WEBDB_MYSQL_HOST. Falsy → early-exit with EventsSyncConfigError. */
  mysqlHost: string | undefined;
  /** EVENTS_LLM_FALLBACK_ENABLED. When true, sync calls the LLM cascade
   *  for events with no extracted location (~12% of rows). */
  llmFallbackEnabled: boolean;
  /** Optionaler Fortschritts-Emitter für die SSE-Route (/api/events/sync):
   *  meldet 'locations' nach dem LLM-Fallback und 'synced' nach Upsert+Prune,
   *  damit der Stream während langer Läufe echte Progress-Frames trägt.
   *  Der CLI-Pfad (scripts/sync-events.ts) lässt ihn einfach weg. */
  onProgress?: (
    event: 'locations' | 'synced',
    data: Record<string, number>,
  ) => void;
}

/** Wortlaut-SSOT für den deaktivierten Sync: die SSE-Route pre-checkt den
 *  Host VOR dem Stream-Start und braucht denselben Text als Plain-JSON-503;
 *  hier zentral, damit Route und EventsSyncConfigError nicht driften. */
export const EVENTS_SYNC_DISABLED_MESSAGE =
  'WEBDB_MYSQL_HOST ist nicht gesetzt — der MySQL-Sync ist deaktiviert. Setze die Variable in .env.local, um Events aus der WEBDB zu ziehen.';

/** Thrown when mysqlHost is missing. The API route maps this to a 503
 *  with a friendly message; any other MySQL error (connection refused,
 *  timeout) escapes as a 500 via withApiError so logs catch it. */
export class EventsSyncConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EventsSyncConfigError';
  }
}

export interface EventsUpsertResult {
  imported: number;
  updated: number;
  /** uids, die vorher als hidden/deleted markiert waren und jetzt wieder
   *  sichtbar sind (typo3_state → 'active'). */
  restored: number[];
}

/** Drizzle-Executor: entweder der Pool-`db` oder eine laufende Transaktion.
 *  Lässt Aufrufer den Upsert in eine größere atomare Einheit ziehen (z. B. der
 *  JSON-Import-Runner, der Upsert + ingest_runs-Journal gemeinsam committet). */
/** Woher die Zeile stammt (Spalte `discovered_via`, Migration 20260903000001).
 *
 *  'feed' HEILT: liefert der nächtliche Export ein Event, das wir bisher nur
 *  aus einem Dump kannten, fällt der Marker zurück auf 'feed' — die Lücke ist
 *  dann ja geschlossen. Umgekehrt stuft ein Dump-Import eine bekannte Zeile
 *  NIE herab; 'webdb_dump' wird nur beim INSERT gesetzt. Dadurch heißt der
 *  Marker dauerhaft genau das, was er behauptet: „der Export hat dieses Event
 *  noch nie geliefert" — und die Events, die bloß auf ihren nächsten
 *  Delta-Lauf warten, räumen sich von selbst wieder ab. */
export type EventSource = 'feed' | 'webdb_dump';

export type EventsDbExecutor =
  | typeof db
  | Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Vergleichsform des Beschreibungstexts: ohne Tags, Leerraum zusammengefasst,
 *  leer → NULL. Der Dump speichert z. B. „ Date: …, Speaker: … “ mit Leerzeichen
 *  am Rand, der Feed liefert denselben Text getrimmt; das ist keine Änderung. */
const bodyKey = (expr: SQL) =>
  sql`NULLIF(btrim(regexp_replace(regexp_replace(${expr}, '<[^>]*>', ' ', 'g'), '[[:space:]]+', ' ', 'g')), '')`;

/** Wann eine Änderung am Beschreibungstext eine Bewertung neu auslöst.
 *  - 'never': nie. Der Text wird übernommen, Score und Begründung bleiben.
 *  - 'changed': bei echter Textänderung (Vergleichsform bodyKey); ein erster
 *    Text, wo vorher keiner war, zählt nicht.
 *  - 'changed_or_first': auch beim ersten Text.
 *  Titel, Teaser, Information und Beginn lösen unabhängig davon aus. */
export type BodytextRescore = 'never' | 'changed' | 'changed_or_first';

/** Nutzerentscheidung 2026-11-27: „keine neue Bewertung einstweilen“. Der
 *  Export liefert seitdem bodytext und ersetzt damit Dump-Texte; die 167
 *  bewerteten künftigen Events sollen ihre Bewertung behalten. Später
 *  zuschalten: hier 'changed' oder 'changed_or_first' setzen
 *  (docs/EVENTS_FEATURE.md, „Neubewertung“). */
export const BODYTEXT_RESCORE: BodytextRescore = 'never';

export interface UpsertEventsOptions {
  /** Überschreibt BODYTEXT_RESCORE, für Tests. */
  bodytextRescore?: BodytextRescore;
}

/** Bulk INSERT … ON CONFLICT (webdb_uid) DO UPDATE in a single round-trip.
 *  The maintainer columns (decision, decided_at, flag_notes, created_at) are
 *  omitted from the SET list by construction, so a re-sync from ANY source
 *  never overwrites triage progress.
 *
 *  BESTANDSSCHUTZ (source 'feed'): the JSON export carries no url/lang/
 *  available_langs and, until 2026-11-27, no bodytext. A value the feed leaves
 *  empty therefore means "unknown", never "cleared": it keeps the stored value
 *  (from a WebDB dump). A feed bodytext that differs from the stored one only
 *  in form (bodyKey) keeps the stored one too. The dump stays authoritative for
 *  all four columns, as before.
 *
 *  RE-SCORE ON CONTENT CHANGE: the LLM scoring columns are normally preserved
 *  too, BUT when a re-sync brings genuinely different scoring-relevant content
 *  (title/teaser/bodytext/event_information/event_at) for a STILL-UPCOMING event,
 *  they are reset (analysis_status→'pending', score/dims/text→NULL) so the event
 *  re-enters the candidate pool (event-candidates filters event_score IS NULL) and
 *  gets re-scored — a stale edit shouldn't keep an outdated score. The `event_at
 *  >= NOW()` guard means a past event that gets edited never loses its historical
 *  score (past events are never re-scored). An idempotent re-sync (identical
 *  content) is a no-op via IS DISTINCT FROM, so scores survive normal re-syncs.
 *  bodytext is compared in its bodyKey form, so a change of form only (spaces,
 *  tags) never re-scores. Whether a real bodytext change re-scores at all is
 *  BODYTEXT_RESCORE (currently 'never'). A feed value that is kept
 *  (BESTANDSSCHUTZ) never counts as a change.
 *
 *  `xmax = 0` is Postgres' canonical inserted-vs-updated marker on UPSERT — a
 *  freshly inserted row has xmax = 0, a row updated by the ON CONFLICT branch
 *  carries the current transaction id, so the same RETURNING column tells us
 *  which branch the row took.
 *
 *  TYPO3-STATUS: jede Zeile, die hier ankommt, ist laut ihrer Quelle sichtbar.
 *  Der Dump filtert deleted/hidden an der Quelle, der Feed-Adapter trennt sie
 *  vorher ab (markWithdrawnEvents). Deshalb setzt der Upsert `typo3_state`
 *  immer auf 'active' und holt damit ein früher markiertes Event zurück. Welche
 *  das waren, sagt ein SELECT vor dem Upsert (`restored`): RETURNING sieht nur
 *  die neuen Werte.
 *
 *  Shared by syncUpcomingEvents (WEBDB MySQL) and scripts/import-events-json.ts
 *  (TYPO3 JSON export, Redmine #4165) so the SET list can never drift between
 *  the two ingestion paths. */
export async function upsertEvents(
  normalized: NormalizedEvent[],
  executor: EventsDbExecutor = db,
  source: EventSource = 'feed',
  { bodytextRescore = BODYTEXT_RESCORE }: UpsertEventsOptions = {},
): Promise<EventsUpsertResult> {
  if (normalized.length === 0) return { imported: 0, updated: 0, restored: [] };
  const comingBack = await executor
    .select({ uid: eventsTable.webdbUid })
    .from(eventsTable)
    .where(
      and(
        inArray(eventsTable.webdbUid, normalized.map((e) => e.webdbUid)),
        ne(eventsTable.typo3State, 'active'),
      ),
    );
  const feed = source === 'feed';
  // Der Wert, den bodytext nach dem Update hat (siehe BESTANDSSCHUTZ).
  const newBodytext = feed
    ? sql`CASE WHEN excluded.bodytext IS NULL OR ${bodyKey(sql`${eventsTable.bodytext}`)} IS NOT DISTINCT FROM ${bodyKey(sql`excluded.bodytext`)} THEN ${eventsTable.bodytext} ELSE excluded.bodytext END`
    : sql`excluded.bodytext`;
  // Löst der Text eine Neubewertung aus? Siehe BODYTEXT_RESCORE.
  const oldKey = bodyKey(sql`${eventsTable.bodytext}`);
  const bodytextChanged =
    bodytextRescore === 'never'
      ? sql`FALSE`
      : bodytextRescore === 'changed'
        ? sql`(${oldKey} IS DISTINCT FROM ${bodyKey(newBodytext)} AND ${oldKey} IS NOT NULL)`
        : sql`(${oldKey} IS DISTINCT FROM ${bodyKey(newBodytext)})`;
  // TRUE when this re-sync changes scoring-relevant content of an upcoming event
  // → its cached analysis is stale and must be recomputed.
  const rescore = sql`(
    excluded.event_at >= NOW() AND (
      ${eventsTable.title} IS DISTINCT FROM excluded.title OR
      ${eventsTable.teaser} IS DISTINCT FROM excluded.teaser OR
      ${bodytextChanged} OR
      ${eventsTable.eventInformation} IS DISTINCT FROM excluded.event_information OR
      ${eventsTable.eventAt} IS DISTINCT FROM excluded.event_at
    )
  )`;
  const upserted = await executor
    .insert(eventsTable)
    .values(normalized.map((e) => ({ ...e, discoveredVia: source, typo3State: 'active' })))
    .onConflictDoUpdate({
      target: eventsTable.webdbUid,
      set: {
        title: sql`excluded.title`,
        teaser: sql`excluded.teaser`,
        bodytext: newBodytext,
        eventInformation: sql`excluded.event_information`,
        eventAt: sql`excluded.event_at`,
        eventEndAt: sql`excluded.event_end_at`,
        locationTitle: sql`excluded.location_title`,
        organizerTitle: sql`excluded.organizer_title`,
        institute: sql`excluded.institute`,
        url: feed ? sql`COALESCE(excluded.url, ${eventsTable.url})` : sql`excluded.url`,
        lang: feed ? sql`COALESCE(excluded.lang, ${eventsTable.lang})` : sql`excluded.lang`,
        availableLangs: feed
          ? sql`CASE WHEN cardinality(excluded.available_langs) > 0 THEN excluded.available_langs ELSE ${eventsTable.availableLangs} END`
          : sql`excluded.available_langs`,
        // Siehe EventSource: nur der Feed schreibt hier, ein Dump-Import lässt
        // den bestehenden Marker unangetastet.
        discoveredVia:
          source === 'feed' ? sql`'feed'` : sql`${eventsTable.discoveredVia}`,
        // Siehe TYPO3-STATUS: die Quelle meldet das Event sichtbar.
        typo3State: sql`'active'`,
        syncedAt: sql`NOW()`,
        // Re-score triggers: reset cached analysis iff content materially changed.
        analysisStatus: sql`CASE WHEN ${rescore} THEN 'pending' ELSE ${eventsTable.analysisStatus} END`,
        eventScore: sql`CASE WHEN ${rescore} THEN NULL ELSE ${eventsTable.eventScore} END`,
        publicAppeal: sql`CASE WHEN ${rescore} THEN NULL ELSE ${eventsTable.publicAppeal} END`,
        scientificSignificance: sql`CASE WHEN ${rescore} THEN NULL ELSE ${eventsTable.scientificSignificance} END`,
        reach: sql`CASE WHEN ${rescore} THEN NULL ELSE ${eventsTable.reach} END`,
        timeliness: sql`CASE WHEN ${rescore} THEN NULL ELSE ${eventsTable.timeliness} END`,
        pitchSuggestion: sql`CASE WHEN ${rescore} THEN NULL ELSE ${eventsTable.pitchSuggestion} END`,
        suggestedAngle: sql`CASE WHEN ${rescore} THEN NULL ELSE ${eventsTable.suggestedAngle} END`,
        targetAudience: sql`CASE WHEN ${rescore} THEN NULL ELSE ${eventsTable.targetAudience} END`,
        reasoning: sql`CASE WHEN ${rescore} THEN NULL ELSE ${eventsTable.reasoning} END`,
        llmModel: sql`CASE WHEN ${rescore} THEN NULL ELSE ${eventsTable.llmModel} END`,
        analysisCost: sql`CASE WHEN ${rescore} THEN NULL ELSE ${eventsTable.analysisCost} END`,
      },
    })
    .returning({ inserted: sql<boolean>`(xmax = 0)` });

  const imported = upserted.reduce((n, r) => n + (r.inserted ? 1 : 0), 0);
  return {
    imported,
    updated: upserted.length - imported,
    restored: comingBack.map((r) => r.uid).sort((a, b) => a - b),
  };
}

export interface WithdrawnApplyResult {
  /** Bekannte Events, deren Status dieser Lauf geändert hat. */
  marked: WithdrawnEvent[];
  /** Bekannte Events, die schon so markiert waren. */
  unchanged: WithdrawnEvent[];
  /** Unbekannte uids: werden nicht angelegt. */
  notCreated: WithdrawnEvent[];
}

export interface MarkWithdrawnOptions {
  /** `synced_at` mitstempeln wie upsertEvents (Default). Das Backfill-Skript
   *  schaltet es ab: es ist kein Import, `MAX(synced_at)` soll weiter den
   *  letzten echten Lauf zeigen. */
  touchSyncedAt?: boolean;
}

/** Markiert Events, die der Feed als deleted oder hidden meldet, statt sie zu
 *  löschen oder anzulegen (Fix 2026-12-03, Migration 20261203000001).
 *
 *  - Bekannte uid: `typo3_state` wird 'hidden' bzw. 'deleted'. Alles andere
 *    bleibt, auch Bewertung, Entscheidung und Notizen; die Zeile fällt nur aus
 *    Pool, Liste und Kalender. Ein späterer sichtbarer Datensatz holt sie über
 *    upsertEvents zurück.
 *  - Unbekannte uid: nichts. Ein Testevent oder eine gelöschte Kopie soll gar
 *    nicht erst entstehen; die Liste `notCreated` geht in den Ingest-Report.
 *
 *  Erst lesen, dann schreiben (höchstens zwei UPDATEs, je Zustand eins): so
 *  trennt das Ergebnis neu markiert, schon markiert und unbekannt, ohne
 *  RETURNING alter Werte. Der Aufrufer bündelt beides in seiner Transaktion. */
export async function markWithdrawnEvents(
  withdrawn: WithdrawnEvent[],
  executor: EventsDbExecutor = db,
  { touchSyncedAt = true }: MarkWithdrawnOptions = {},
): Promise<WithdrawnApplyResult> {
  const result: WithdrawnApplyResult = { marked: [], unchanged: [], notCreated: [] };
  if (withdrawn.length === 0) return result;

  const rows = await executor
    .select({ uid: eventsTable.webdbUid, state: eventsTable.typo3State })
    .from(eventsTable)
    .where(inArray(eventsTable.webdbUid, withdrawn.map((w) => w.webdbUid)));
  const current = new Map(rows.map((r) => [r.uid, r.state]));
  for (const w of withdrawn) {
    const was = current.get(w.webdbUid);
    if (was === undefined) result.notCreated.push(w);
    else if (was === w.state) result.unchanged.push(w);
    else result.marked.push(w);
  }

  const targets = touchSyncedAt ? [...result.marked, ...result.unchanged] : result.marked;
  for (const state of ['hidden', 'deleted'] as const) {
    const uids = targets.filter((w) => w.state === state).map((w) => w.webdbUid);
    if (uids.length === 0) continue;
    await executor
      .update(eventsTable)
      .set(touchSyncedAt ? { typo3State: state, syncedAt: sql`NOW()` } : { typo3State: state })
      .where(inArray(eventsTable.webdbUid, uids));
  }
  return result;
}

export async function syncUpcomingEvents(
  options: SyncOptions,
): Promise<EventsSyncResult> {
  const startedAt = Date.now();

  // mysqlHost is opt-in at the env level (boot validator allows it empty
  // because /events stays bedienbar without sync); enforce here at the
  // boundary instead so the read path doesn't carry this dependency.
  if (!options.mysqlHost) {
    throw new EventsSyncConfigError(EVENTS_SYNC_DISABLED_MESSAGE);
  }

  const rawRows = await fetchTypo3Events();

  const normalized: NormalizedEvent[] = [];
  let skipped = 0;
  for (const raw of rawRows) {
    const n = normalizeTypo3Event(raw);
    if (n) normalized.push(n);
    else skipped++;
  }

  if (normalized.length === 0) {
    return {
      imported: 0,
      updated: 0,
      pruned: 0,
      skipped,
      llm_locations_filled: 0,
      total_from_mysql: rawRows.length,
      ms: Date.now() - startedAt,
    };
  }

  // Phase-2 fallback: ask DeepSeek (via OpenRouter) for the ~12% events
  // whose location the cheerio walker couldn't extract. Off by default;
  // caller decides via SyncOptions.llmFallbackEnabled. Mutates `normalized`
  // in place so the UPSERT below picks up the filled-in locationTitle.
  const llmLocationsFilled = options.llmFallbackEnabled
    ? await fillMissingLocationsViaLlm(normalized)
    : 0;
  options.onProgress?.('locations', { llm_locations_filled: llmLocationsFilled });

  // Single-source the UPSERT (and its maintainer/scoring-column omissions) in
  // upsertEvents so this MySQL path and the JSON-export importer can't drift.
  const { imported, updated } = await upsertEvents(normalized);

  // Prune upcoming rows that are NOT in the incoming set. Catches translations
  // we used to mirror separately (l10n_parent>0, now filtered out at the
  // source) and events the editors removed from WebDB. Scoped to `event_at >=
  // NOW()` so past rows keep their triage history. Drizzle's `.returning()`
  // gives us the pruned ids for the result counter; the actual delete is a
  // single round-trip.
  const incomingUids = normalized.map((n) => n.webdbUid);
  const prunedRows = await db
    .delete(eventsTable)
    .where(
      and(
        gte(eventsTable.eventAt, sql`NOW()`),
        notInArray(eventsTable.webdbUid, incomingUids),
      ),
    )
    .returning({ id: eventsTable.id });

  options.onProgress?.('synced', {
    imported,
    updated,
    pruned: prunedRows.length,
  });

  return {
    imported,
    updated,
    pruned: prunedRows.length,
    skipped,
    llm_locations_filled: llmLocationsFilled,
    total_from_mysql: rawRows.length,
    ms: Date.now() - startedAt,
  };
}
