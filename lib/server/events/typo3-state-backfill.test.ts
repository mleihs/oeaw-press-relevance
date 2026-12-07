import { describe, it, expect } from 'vitest';
import {
  LEGACY_WITHDRAWN_UIDS,
  candidateUids,
  compareWithExpected,
  planBackfill,
  replayArchives,
  writesOf,
  type ArchivedExport,
  type BackfillRow,
  type Sighting,
} from './typo3-state-backfill';

// Synthetische Archive in der Form des Exports vom 2026-12-02 (15 Felder).
const START = 1_800_000_000; // 2027-01-15, Startzeit der Datensätze
const rec = (uid: number, over: Record<string, unknown> = {}) => ({
  uid,
  pid: 1,
  title: `Event ${uid}`,
  datetime: START,
  event_end: 0,
  full_day: 0,
  organizer_simple: null,
  location_simple: null,
  teaser: null,
  path_segment: `e-${uid}`,
  event_information: null,
  bodytext: null,
  suggest_for_oeaw_web_calendar: 0,
  deleted: 0,
  hidden: 0,
  ...over,
});
const archive = (label: string, ts: number | null, records: unknown[]): ArchivedExport => ({
  label,
  json: {
    meta: ts === null ? { generated_at_readable: label } : { generated_at_timestamp: ts },
    data: { ACDH: { events: records } },
  },
});

const DAY = 86_400;
const T1 = 1_795_000_000;
const T2 = T1 + DAY;
const T3 = T2 + DAY;

describe('replayArchives', () => {
  it('nimmt je uid die letzte Sichtung, sortiert nach Exportzeit statt nach Eingabe', () => {
    const { last, order } = replayArchives([
      archive('c.json.gz', T3, [rec(1, { deleted: '1' }), rec(2)]),
      archive('a.json.gz', T1, [rec(1), rec(2, { hidden: 1 }), rec(3, { hidden: 1 })]),
      archive('b.json.gz', T2, [rec(3, { deleted: 1, hidden: 1 })]),
    ]);
    expect(order.map((o) => o.label)).toEqual(['a.json.gz', 'b.json.gz', 'c.json.gz']);
    // 1: erst sichtbar, zuletzt gelöscht.
    expect(last.get(1)).toEqual({ state: 'deleted', generatedAt: T3, label: 'c.json.gz', title: 'Event 1' });
    // 2: erst verborgen, zuletzt wieder sichtbar.
    expect(last.get(2)).toMatchObject({ state: 'active', generatedAt: T3 });
    // 3: deleted schlägt hidden.
    expect(last.get(3)).toMatchObject({ state: 'deleted', generatedAt: T2, label: 'b.json.gz' });
  });

  it('ein sichtbarer Datensatz ohne Startzeit holt nichts zurück, wie im Nachtimport', () => {
    const { last } = replayArchives([
      archive('a', T1, [rec(1, { hidden: 1 })]),
      archive('b', T2, [rec(1, { datetime: 0 })]),
    ]);
    expect(last.get(1)).toMatchObject({ state: 'hidden', generatedAt: T1 });
  });

  it('ein zurückgezogener Datensatz zählt auch ohne Startzeit', () => {
    const { last } = replayArchives([
      archive('a', T1, [rec(1)]),
      archive('b', T2, [rec(1, { datetime: 0, deleted: 1 })]),
    ]);
    expect(last.get(1)).toMatchObject({ state: 'deleted', generatedAt: T2 });
  });

  it('Exporte ohne Zeitstempel zählen als die ältesten und werden gemeldet', () => {
    const { last, warnings, order } = replayArchives([
      archive('z-undatiert', null, [rec(1, { deleted: 1 })]),
      archive('a', T1, [rec(1)]),
    ]);
    expect(order.map((o) => o.label)).toEqual(['z-undatiert', 'a']);
    expect(last.get(1)).toMatchObject({ state: 'active', generatedAt: T1 });
    expect(warnings).toEqual(['z-undatiert: kein generated_at_timestamp, zählt als ältester Export']);
  });

  it('zählt doppelt archivierte Exporte einmal und meldet unlesbare Flags', () => {
    const r = replayArchives([
      archive('a-1', T1, [rec(1, { hidden: 'ja' })]),
      archive('a-2', T1, [rec(1, { hidden: 'ja' })]),
      archive('b', T2, [rec(2)]),
    ]);
    expect(r.distinctExports).toBe(2);
    expect(r.last.get(1)).toMatchObject({ state: 'active' });
    expect(r.warnings).toEqual([
      'a-1: deleted/hidden nicht lesbar, als sichtbar gezählt: uid 1',
      'a-2: deleted/hidden nicht lesbar, als sichtbar gezählt: uid 1',
    ]);
  });
});

const seen = (state: Sighting['state'], generatedAt: number | null = T1): Sighting => ({
  state,
  generatedAt,
  label: 'x',
  title: 't',
});
const row = (uid: number, over: Partial<BackfillRow> = {}): BackfillRow => ({
  uid,
  state: 'active',
  syncedAt: T1 + 3.5 * 3600, // Nachtimport um 06:30 nach dem Export um 03:00
  eventAt: '2027-01-15 10:00:00+00',
  title: `Event ${uid}`,
  score: null,
  decision: 'undecided',
  ...over,
});

describe('planBackfill', () => {
  it('markiert bekannte Zeilen mit zurückgezogener letzter Sichtung, sonst nichts', () => {
    const last = new Map<number, Sighting>([
      [1, seen('deleted')],
      [2, seen('hidden')],
      [3, seen('active')],
      [4, seen('deleted')],
      [5, seen('deleted')],
    ]);
    const plan = planBackfill(last, [row(1), row(2), row(3), row(5, { state: 'hidden' })]);
    expect(plan.map((e) => [e.uid, e.action, e.target])).toEqual([
      [1, 'mark', 'deleted'],
      [2, 'mark', 'hidden'],
      [4, 'not_in_db', 'deleted'],
      // hidden → deleted: der neuere Beleg gilt.
      [5, 'mark', 'deleted'],
    ]);
    expect(writesOf(plan).map((e) => e.uid)).toEqual([1, 2, 5]);
  });

  it('lässt schon markierte Zeilen stehen', () => {
    const plan = planBackfill(new Map([[1, seen('hidden')]]), [row(1, { state: 'hidden' })]);
    expect(plan).toMatchObject([{ uid: 1, action: 'already', target: 'hidden' }]);
    expect(writesOf(plan)).toEqual([]);
  });

  it('Wächter: nach dem Beleg noch importiert oder Beleg ohne Zeit → stehen lassen, außer mit force', () => {
    const last = new Map<number, Sighting>([
      [1, seen('deleted', T1)],
      [2, seen('deleted', T1)],
      [3, seen('hidden', null)],
      [4, seen('deleted', T1)],
    ]);
    const rows = [
      row(1, { syncedAt: T1 + 23 * 3600 }), // innerhalb der Toleranz
      row(2, { syncedAt: T1 + 25 * 3600 }), // ein Dump zwei Tage später
      row(3),
      row(4, { syncedAt: T1 + 30 * DAY }),
    ];
    expect(planBackfill(last, rows).map((e) => e.action)).toEqual(['mark', 'synced_later', 'no_timestamp', 'synced_later']);
    expect(planBackfill(last, rows, { force: new Set([2, 3]) }).map((e) => e.action)).toEqual([
      'mark',
      'force',
      'force',
      'synced_later',
    ]);
    expect(planBackfill(last, rows, { graceHours: 48 }).map((e) => e.action)).toEqual([
      'mark',
      'mark',
      'no_timestamp',
      'synced_later',
    ]);
  });

  it('meldet markierte Zeilen, die im Archiv zuletzt sichtbar sind, ohne sie anzufassen', () => {
    const plan = planBackfill(new Map([[1, seen('active')]]), [row(1, { state: 'deleted' }), row(2, { state: 'hidden' })]);
    expect(plan.map((e) => [e.uid, e.action])).toEqual([
      [1, 'archive_active'],
      [2, 'archive_active'],
    ]);
    expect(writesOf(plan)).toEqual([]);
  });

  it('only: genau diese uids, ohne Beleg wird nichts markiert', () => {
    const last = new Map<number, Sighting>([
      [1, seen('deleted')],
      [2, seen('deleted')],
      [3, seen('active')],
    ]);
    const plan = planBackfill(last, [row(1), row(2), row(3), row(9, { state: 'hidden' })], { only: new Set([1, 3, 4]) });
    expect(plan.map((e) => [e.uid, e.action])).toEqual([
      [1, 'mark'],
      [3, 'no_evidence'],
      [4, 'no_evidence'],
    ]);
  });
});

describe('candidateUids und compareWithExpected', () => {
  it('lädt alle uids mit zurückgezogener letzter Sichtung, mit only genau diese', () => {
    const last = new Map<number, Sighting>([
      [3, seen('hidden')],
      [1, seen('deleted')],
      [2, seen('active')],
    ]);
    expect(candidateUids(last)).toEqual([1, 3]);
    expect(candidateUids(last, new Set([2, 7]))).toEqual([2, 7]);
  });

  it('vergleicht den Befund mit der erwarteten Liste', () => {
    const last = new Map<number, Sighting>([
      [1, seen('deleted')],
      [2, seen('hidden')],
      [5, seen('deleted')],
    ]);
    const plan = planBackfill(last, [row(1), row(2, { state: 'hidden' }), row(5)]);
    expect(compareWithExpected(plan, [1, 2, 3])).toEqual({ missing: [3], extra: [5] });
  });

  it('die zwölf Altzeilen, darunter die drei künftigen', () => {
    expect(LEGACY_WITHDRAWN_UIDS).toHaveLength(12);
    expect(new Set(LEGACY_WITHDRAWN_UIDS).size).toBe(12);
    expect([...LEGACY_WITHDRAWN_UIDS]).toEqual([...LEGACY_WITHDRAWN_UIDS].sort((a, b) => a - b));
    expect(LEGACY_WITHDRAWN_UIDS).toEqual(expect.arrayContaining([40501, 40612, 40706]));
  });
});
