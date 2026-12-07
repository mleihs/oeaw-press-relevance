// TYPO3-events JSON-export adapter. Pure transform: parses the grouped JSON
// export that OeAW/Florian publishes (Redmine #4165,
// https://www.oeaw.ac.at/fileadmin/exports/event_news_grouped.json) into the
// same NormalizedEvent shape the WEBDB-MySQL adapter (./typo3-events) produces,
// so both feed the identical UPSERT in lib/server/events/sync.ts.
//
// Export shape:
//   { meta: { generated_at_timestamp, generated_at_readable },
//     data: { "<INSTITUTE>": { events: [ { uid, datetime, ... } ] }, ... } }
// The data key (e.g. "GMI") is the institute label and maps straight to the
// events.institute TEXT column — no orgunit FK.
//
// Compared to the MySQL adapter the export is "thinner": it carries no
// sys_language_uid (→ lang/availableLangs unknown) and no externalurl/internalurl
// (→ url null; see typo3-events.buildUrl for why path_segment is NOT faked into
// a URL). Those become null/[] here; upsertEvents never lets the feed clear a
// stored value for them (Bestandsschutz, lib/server/events/sync.ts).
//
// `bodytext` is new (first seen 2026-11-27 on the test instance wwwt1, on www
// since the export of 2026-12-02). It is the same TYPO3 column the dump path
// reads: for GMI talks both deliver the identical "Date: …, Time: …,
// Speaker: …" summary with surrounding spaces. Trimmed here; a missing or
// blank value becomes null, which upsertEvents treats as "unknown", not as
// "cleared".
//
// DELETED / HIDDEN (Fix 2026-12-03). Anders als der Dump-Pfad, der beide Flags
// an der Quelle filtert (`deleted = 0 AND hidden = 0`), liefert der Export
// gelöschte und verborgene Datensätze mit: Testevents, gelöschte Kopien,
// verborgene Entwürfe. Bis zum Fix kamen sie als normale Events in Liste, Pool
// und Bewertung. Jetzt trennt der Adapter sie ab (`withdrawn`): sie werden nie
// angelegt, ein schon bekanntes Event markiert lib/server/events/sync.ts
// (markWithdrawnEvents). Die Flags kommen als 0/1, als Zahl oder als String;
// fehlen sie (Exporte vor November), gilt 0. Ein unlesbarer Wert lässt den
// Datensatz durch wie vor dem Fix und steht in `unreadableFlags`.
//
// Feldnamen, die der Adapter nicht kennt, sammelt er in `unknownFields`
// (Events) und `unknownKeys` (Struktur außerhalb der Events). Der Runner
// schreibt sie in den Ingest-Report, statt sie still zu verwerfen: so fällt
// ein neues Exportfeld auf, bevor es Wochen ungenutzt durchläuft.
//
// No DB, no network, no clock — trivially unit-testable.

import type { Typo3State, Typo3WithdrawnState } from '@/lib/shared/types';
import { tsTimestamp, nullIfEmpty } from './webdb-normalize';
import {
  extractLocationFromEventInfo,
  type NormalizedEvent,
} from './typo3-events';

/** Ein TYPO3-Flag (0/1). Je nach Export als Zahl oder String. */
export type Typo3Flag = number | string | boolean | null;

/** A single event object inside `data.<INSTITUTE>.events`. Only `uid`,
 *  `title` and `datetime` are relied on; the rest are best-effort. */
export interface RawJsonEvent {
  uid: number;
  pid?: number;
  title: string;
  datetime: number;
  event_end?: number | null;
  full_day?: number;
  organizer_simple?: string | null;
  location_simple?: string | null;
  teaser?: string | null;
  path_segment?: string | null;
  event_information?: string | null;
  /** Seit dem Export vom 2026-11-27 (zuerst auf wwwt1). Fehlt in älteren Exporten. */
  bodytext?: string | null;
  /** TYPO3-Soft-Delete. 1 → nie anlegen, ein bekanntes Event markieren. */
  deleted?: Typo3Flag;
  /** TYPO3-„verbergen". 1 → wie deleted, mit Status 'hidden'. */
  hidden?: Typo3Flag;
  /** Steht im Export, wird nicht übernommen. */
  suggest_for_oeaw_web_calendar?: Typo3Flag;
}

/** Jeder Feldname, den ein Event im Export tragen darf, auch die, die der
 *  Adapter nicht übernimmt (pid, full_day, path_segment, suggest_…). Alles
 *  andere landet in `unknownFields`. Stand 2026-12-03: 15 Felder. */
export const KNOWN_EVENT_FIELDS: ReadonlySet<string> = new Set([
  'uid',
  'pid',
  'title',
  'datetime',
  'event_end',
  'full_day',
  'organizer_simple',
  'location_simple',
  'teaser',
  'path_segment',
  'event_information',
  'bodytext',
  'deleted',
  'hidden',
  'suggest_for_oeaw_web_calendar',
] as const satisfies readonly (keyof RawJsonEvent)[]);

const KNOWN_TOP_KEYS: ReadonlySet<string> = new Set(['meta', 'data']);
const KNOWN_META_KEYS: ReadonlySet<string> = new Set([
  'generated_at_timestamp',
  'generated_at_readable',
]);

/** Either `{ events: [...] }` (current shape) or a bare array — tolerated so a
 *  future flattening of the export doesn't silently import zero rows. */
type InstituteGroup = { events?: RawJsonEvent[] } | RawJsonEvent[];

export interface EventNewsGroupedExport {
  meta?: {
    generated_at_timestamp?: number;
    generated_at_readable?: string;
  };
  data?: Record<string, InstituteGroup>;
}

/** Ein Datensatz mit deleted = 1 oder hidden = 1. */
export interface WithdrawnEvent {
  webdbUid: number;
  state: Typo3WithdrawnState;
  /** Nur für den Bericht: ein nie angelegtes Event kennt die DB nicht. */
  title: string;
}

export interface ParsedEventExport {
  /** Sichtbare Events (deleted = 0, hidden = 0), bereit für upsertEvents. */
  events: NormalizedEvent[];
  /** Gelöschte oder verborgene Datensätze: nie anlegen, Bestand markieren. */
  withdrawn: WithdrawnEvent[];
  /** rows dropped for a non-positive `datetime` (no usable start). */
  skipped: number;
  /** rows dropped because their webdb_uid already appeared (first wins). */
  duplicates: number;
  /** institute group keys seen, in export order. */
  institutes: string[];
  /** meta.generated_at_readable — human-readable export timestamp. */
  generatedAt: string | null;
  /** meta.generated_at_timestamp — the ingest_runs cursor key for this feed
   *  (idempotency: skip a (feed, generated_at_timestamp) already applied). */
  generatedAtTimestamp: number | null;
  /** Unbekannte Feldnamen in Events, sortiert. */
  unknownFields: string[];
  /** Unbekannte Schlüssel außerhalb der Events, als Pfad: `<top>`,
   *  `meta.<key>`, `data.*.<key>` (Institut als *), sortiert. */
  unknownKeys: string[];
  /** uids, deren deleted/hidden nicht lesbar war; sie gelten als sichtbar. */
  unreadableFlags: number[];
}

/** Getrimmt, leer → null. Der Export liefert den Text mit Leerzeichen am Rand. */
function trimmedOrNull(s: string | null | undefined): string | null {
  const t = s?.trim();
  return t ? t : null;
}

/** Liest ein TYPO3-Flag: 0/1 als Zahl, String oder Boolean. Fehlt es oder ist
 *  es leer, gilt 0, denn Exporte vor November 2026 kannten deleted/hidden noch
 *  nicht. Alles andere ist unlesbar (null). */
export function readTypo3Flag(v: unknown): boolean | null {
  const x = typeof v === 'string' ? v.trim().toLowerCase() : v;
  if (x === undefined || x === null || x === '') return false;
  if (x === 0 || x === '0' || x === false || x === 'false') return false;
  if (x === 1 || x === '1' || x === true || x === 'true') return true;
  return null;
}

/** Status eines Datensatzes aus deleted/hidden. deleted schlägt hidden: ein
 *  gelöschter Datensatz ist weg, ob verborgen oder nicht. Ein unlesbares Flag
 *  zählt als 0 (wie vor dem Fix) und wird gemeldet. */
export function typo3StateOf(raw: Pick<RawJsonEvent, 'deleted' | 'hidden'>): {
  state: Typo3State;
  unreadable: boolean;
} {
  const deleted = readTypo3Flag(raw.deleted);
  const hidden = readTypo3Flag(raw.hidden);
  return {
    state: deleted ? 'deleted' : hidden ? 'hidden' : 'active',
    unreadable: deleted === null || hidden === null,
  };
}

/** Pure transform of one raw export event. Returns null when the row has no
 *  usable start (`datetime <= 0`), mirroring normalizeTypo3Event so callers
 *  count it as `skipped` rather than failing the whole import. Liest
 *  deleted/hidden NICHT: das trennt parseEventNewsGrouped vorher ab. */
export function normalizeJsonEvent(
  raw: RawJsonEvent,
  institute: string | null,
): NormalizedEvent | null {
  const eventAt = tsTimestamp(raw.datetime);
  if (!eventAt) return null;
  const eventInformation = nullIfEmpty(raw.event_information ?? null);
  return {
    webdbUid: raw.uid,
    title: raw.title,
    teaser: nullIfEmpty(raw.teaser ?? null),
    bodytext: trimmedOrNull(raw.bodytext),
    eventInformation,
    eventAt,
    eventEndAt: tsTimestamp(raw.event_end ?? null),
    locationTitle:
      nullIfEmpty(raw.location_simple ?? null) ??
      extractLocationFromEventInfo(eventInformation),
    organizerTitle: nullIfEmpty(raw.organizer_simple ?? null),
    institute: nullIfEmpty(institute),
    url: null, // export has only path_segment; see typo3-events.buildUrl rationale
    lang: null, // export carries no sys_language_uid
    availableLangs: [],
  };
}

const groupEvents = (group: InstituteGroup): RawJsonEvent[] =>
  Array.isArray(group) ? group : (group?.events ?? []);

/** Schlüssel eines einfachen Objekts; Arrays, null und Skalare haben keine. */
const keysOf = (v: unknown): string[] =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v) : [];

/** Walk every institute group, split off deleted/hidden records, normalise
 *  each visible event, and dedupe by webdb_uid (first occurrence wins, visible
 *  or not) — the events UPSERT is a single INSERT … ON CONFLICT statement,
 *  which Postgres rejects if the same conflict key appears twice in one batch,
 *  so a uid that somehow shows up under two institutes must be collapsed here
 *  rather than blowing up the import. A withdrawn record needs no usable start:
 *  it is only marked by uid, never inserted. */
export function parseEventNewsGrouped(
  json: EventNewsGroupedExport,
): ParsedEventExport {
  const events: NormalizedEvent[] = [];
  const withdrawn: WithdrawnEvent[] = [];
  const seen = new Set<number>();
  const institutes: string[] = [];
  const unknownFields = new Set<string>();
  const unknownKeys = new Set<string>();
  const unreadableFlags = new Set<number>();
  let skipped = 0;
  let duplicates = 0;

  for (const key of keysOf(json)) {
    if (!KNOWN_TOP_KEYS.has(key)) unknownKeys.add(key);
  }
  for (const key of keysOf(json?.meta)) {
    if (!KNOWN_META_KEYS.has(key)) unknownKeys.add(`meta.${key}`);
  }

  for (const [institute, group] of Object.entries(json?.data ?? {})) {
    institutes.push(institute);
    for (const key of keysOf(group)) {
      if (key !== 'events') unknownKeys.add(`data.*.${key}`);
    }
    for (const raw of groupEvents(group)) {
      for (const key of keysOf(raw)) {
        if (!KNOWN_EVENT_FIELDS.has(key)) unknownFields.add(key);
      }
      const { state, unreadable } = typo3StateOf(raw);
      if (unreadable) unreadableFlags.add(raw.uid);
      if (state !== 'active') {
        if (seen.has(raw.uid)) {
          duplicates++;
          continue;
        }
        seen.add(raw.uid);
        withdrawn.push({ webdbUid: raw.uid, state, title: String(raw.title ?? '') });
        continue;
      }
      const n = normalizeJsonEvent(raw, institute);
      if (!n) {
        skipped++;
        continue;
      }
      if (seen.has(n.webdbUid)) {
        duplicates++;
        continue;
      }
      seen.add(n.webdbUid);
      events.push(n);
    }
  }

  return {
    events,
    withdrawn,
    skipped,
    duplicates,
    institutes,
    generatedAt: json?.meta?.generated_at_readable ?? null,
    generatedAtTimestamp: json?.meta?.generated_at_timestamp ?? null,
    unknownFields: [...unknownFields].sort(),
    unknownKeys: [...unknownKeys].sort(),
    unreadableFlags: [...unreadableFlags],
  };
}
