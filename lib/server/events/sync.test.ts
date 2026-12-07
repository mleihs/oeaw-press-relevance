import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NormalizedEvent } from '@/lib/server/ingest/adapters/typo3-events';

// ---------------------------------------------------------------------------
// Same strategy as enrichment/batch.test.ts: keep the REAL Drizzle schema (so
// `db.insert(events)` and the conflict target are real Columns) and replace
// only the query executor with a chainable, awaitable builder. Importing the
// real schema via vi.importActual avoids pulling in ./drizzle (which would
// construct a postgres client), so no DB connection is ever attempted.
//
// upsertEvents' contract is enforced by the SET-list *construction*, not by SQL
// semantics: a maintainer/score column that is absent from the SET list simply
// cannot be touched by `ON CONFLICT DO UPDATE` — that's Postgres' guarantee, not
// ours to re-test. So the test pins exactly the SET keys + the xmax=0 accounting.
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => {
  const captured: { target?: unknown; set?: Record<string, unknown> } = {};
  let returningRows: Array<{ inserted: boolean }> = [];
  // SELECT vor dem Upsert (zurückgeholte Events) und in markWithdrawnEvents
  // (Ist-Zustand). Liefert, was der Test vorgibt.
  let selectRows: Array<Record<string, unknown>> = [];
  const updates: Array<{ set: Record<string, unknown>; where: unknown }> = [];

  function insertBuilder() {
    const b: Record<string, unknown> = {};
    b.values = () => b;
    b.onConflictDoUpdate = (cfg: { target: unknown; set: Record<string, unknown> }) => {
      captured.target = cfg.target;
      captured.set = cfg.set;
      return b;
    };
    b.returning = () => Promise.resolve(returningRows);
    return b;
  }

  function selectBuilder() {
    const b: Record<string, unknown> = {};
    b.from = () => b;
    b.where = () => Promise.resolve(selectRows);
    return b;
  }

  function updateBuilder() {
    const entry: { set: Record<string, unknown>; where: unknown } = { set: {}, where: undefined };
    const b: Record<string, unknown> = {};
    b.set = (s: Record<string, unknown>) => {
      entry.set = s;
      return b;
    };
    b.where = (w: unknown) => {
      entry.where = w;
      updates.push(entry);
      return Promise.resolve();
    };
    return b;
  }

  return {
    captured,
    updates,
    insertBuilder,
    selectBuilder,
    updateBuilder,
    setReturning(rows: Array<{ inserted: boolean }>) {
      returningRows = rows;
    },
    setSelect(rows: Array<Record<string, unknown>>) {
      selectRows = rows;
    },
  };
});

vi.mock('@/lib/server/db', async () => {
  const schema = await vi.importActual<typeof import('@/lib/server/db/schema')>(
    '@/lib/server/db/schema',
  );
  return {
    ...schema,
    db: {
      insert: vi.fn(() => h.insertBuilder()),
      select: vi.fn(() => h.selectBuilder()),
      update: vi.fn(() => h.updateBuilder()),
    },
  };
});

import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { BODYTEXT_RESCORE, markWithdrawnEvents, upsertEvents } from './sync';
import { db, events } from '@/lib/server/db';

const insertSpy = vi.mocked(db.insert);
const updateSpy = vi.mocked(db.update);

function makeEvent(overrides: Partial<NormalizedEvent> = {}): NormalizedEvent {
  return {
    webdbUid: 1,
    title: 'Test Event',
    teaser: null,
    bodytext: null,
    eventInformation: null,
    eventAt: '2026-07-01T10:00:00+00:00',
    eventEndAt: null,
    locationTitle: null,
    organizerTitle: null,
    institute: null,
    url: null,
    lang: null,
    availableLangs: [],
    ...overrides,
  };
}

// Content columns the sync ALWAYS overwrites on re-sync (fresh content from the
// source of truth), written as a bare `excluded.<col>`.
const CONTENT_SET_COLUMNS = [
  'title',
  'teaser',
  'bodytext',
  'eventInformation',
  'eventAt',
  'eventEndAt',
  'locationTitle',
  'organizerTitle',
  'institute',
  'url',
  'lang',
  'availableLangs',
  'syncedAt',
  // Herkunft (Migration 20260903000001). Steht bewusst IN der SET-Liste, aber
  // asymmetrisch: der Feed schreibt 'feed' und heilt damit eine frueher nur
  // per Dump gefundene Zeile; ein Dump-Import laesst den Wert stehen. Siehe
  // den eigenen Test weiter unten.
  'discoveredVia',
  // TYPO3-Status (Migration 20261203000001): jede Zeile im Upsert ist laut
  // Quelle sichtbar, der Upsert holt ein markiertes Event also zurück.
  'typo3State',
];

// LLM-analysis columns present in the SET list but ONLY as a guarded reset:
// a CASE that nulls them (analysis_status→'pending') iff scoring-relevant content
// of a still-upcoming event changed, so the event is re-scored; an idempotent
// re-sync leaves them intact. See upsertEvents' `rescore` predicate.
const RESCORE_RESET_COLUMNS = [
  'analysisStatus',
  'eventScore',
  'publicAppeal',
  'scientificSignificance',
  'reach',
  'timeliness',
  'pitchSuggestion',
  'suggestedAngle',
  'targetAudience',
  'reasoning',
  'llmModel',
  'analysisCost',
];

// The full SET list. Exact-equality below means ANY column added to the SET list
// reds this test — the author then has to consciously confirm it should resync.
const EXPECTED_SET_COLUMNS = [...CONTENT_SET_COLUMNS, ...RESCORE_RESET_COLUMNS].sort();

// Maintainer-triage columns (property names from the `events` table in
// lib/server/db/schema.ts). A re-sync from ANY source must leave these fully
// untouched — never overwritten AND never reset — so they must be ABSENT from
// the UPSERT SET list. (The LLM-analysis columns are NO LONGER here: they are in
// the SET list as a guarded re-score reset — see RESCORE_RESET_COLUMNS.)
const PROTECTED_COLUMNS = [
  'decision',
  'decidedAt',
  'flagNotes',
  'createdAt',
  'analyzedAt',
];

beforeEach(() => {
  insertSpy.mockClear();
  updateSpy.mockClear();
  h.captured.set = undefined;
  h.captured.target = undefined;
  h.updates.length = 0;
  h.setReturning([]);
  h.setSelect([]);
});

describe('upsertEvents — maintainer/score-column protection', () => {
  it('omits every maintainer column from the ON CONFLICT SET list', async () => {
    h.setReturning([{ inserted: true }]);
    await upsertEvents([makeEvent()]);

    const setKeys = Object.keys(h.captured.set ?? {});
    for (const col of PROTECTED_COLUMNS) {
      expect(
        setKeys,
        `protected column "${col}" leaked into the UPSERT SET list`,
      ).not.toContain(col);
    }
  });

  it('includes the re-score reset columns as guarded CASE expressions, not bare overwrites', async () => {
    h.setReturning([{ inserted: true }]);
    await upsertEvents([makeEvent()]);

    const set = (h.captured.set ?? {}) as Record<string, unknown>;
    const rawSql = (v: unknown): string =>
      ((v as { queryChunks?: unknown[] }).queryChunks ?? [])
        .map((c) => {
          const cv = (c as { value?: unknown }).value;
          return Array.isArray(cv) ? cv.join('') : typeof cv === 'string' ? cv : '';
        })
        .join(' ')
        .toUpperCase();
    for (const col of RESCORE_RESET_COLUMNS) {
      expect(set, `re-score column "${col}" missing from SET`).toHaveProperty(col);
      expect(rawSql(set[col]), `re-score column "${col}" must be a guarded CASE, not a blind overwrite`)
        .toContain('CASE WHEN');
    }
  });

  it('updates exactly the content + re-score columns on conflict (snapshot of the contract)', async () => {
    h.setReturning([{ inserted: true }]);
    await upsertEvents([makeEvent()]);

    expect(Object.keys(h.captured.set ?? {}).sort()).toEqual(EXPECTED_SET_COLUMNS);
  });

  // Die Asymmetrie ist die ganze Aussage des Markers: sonst wuerde entweder
  // ein Feed-Lauf die Luecke nie als geschlossen melden, oder ein Dump-Import
  // eine regulaer eingelaufene Zeile faelschlich zu einem Fundstueck erklaeren.
  it('laesst nur den Feed die Herkunft heilen, nie den Dump-Import', async () => {
    // Die Chunks eines SQL-Fragments sind entweder String-Literale (.value)
    // oder Column-Objekte (.name) — beide Formen zaehlen hier, denn genau der
    // Unterschied zwischen ihnen ist das, was geprueft wird.
    const chunks = (v: unknown): string => {
      const q = v as { queryChunks?: unknown[] };
      return (q.queryChunks ?? [])
        .map((c) => {
          const cv = (c as { value?: unknown }).value;
          if (Array.isArray(cv)) return cv.join('');
          if (typeof cv === 'string') return cv;
          return (c as { name?: string }).name ?? '';
        })
        .join(' ');
    };

    h.setReturning([{ inserted: true }]);
    await upsertEvents([makeEvent()], undefined, 'feed');
    expect(chunks(h.captured.set?.discoveredVia)).toContain("'feed'");

    h.setReturning([{ inserted: true }]);
    await upsertEvents([makeEvent()], undefined, 'webdb_dump');
    // Der Dump-Zweig schreibt die SPALTE auf sich selbst zurueck, laesst also
    // einen bestehenden 'feed'-Wert unangetastet.
    expect(chunks(h.captured.set?.discoveredVia)).toContain('discovered_via');
    expect(chunks(h.captured.set?.discoveredVia)).not.toContain("'feed'");
  });

  // Bestandsschutz: der Feed liefert url/lang/available_langs nie und bodytext
  // erst seit 27.11.; ein leerer Feed-Wert darf den Dump-Wert nicht löschen.
  // Die Semantik prüft sync-smoke.test.ts gegen echtes Postgres; hier nur,
  // dass die beiden Quellen verschiedene SET-Ausdrücke bekommen.
  it('Feed behält gespeicherte url/lang/available_langs/bodytext, der Dump bleibt maßgeblich', async () => {
    const dialect = new PgDialect();
    const render = (v: unknown) => dialect.sqlToQuery(v as SQL).sql;

    h.setReturning([{ inserted: false }]);
    await upsertEvents([makeEvent()], undefined, 'feed');
    const feedSet = { ...(h.captured.set as Record<string, unknown>) };
    expect(render(feedSet.url)).toBe('COALESCE(excluded.url, "events"."url")');
    expect(render(feedSet.lang)).toBe('COALESCE(excluded.lang, "events"."lang")');
    expect(render(feedSet.availableLangs)).toContain('ELSE "events"."available_langs"');
    expect(render(feedSet.bodytext)).toMatch(/^CASE WHEN excluded\.bodytext IS NULL OR .* THEN "events"\."bodytext" ELSE excluded\.bodytext END$/);

    h.setReturning([{ inserted: false }]);
    await upsertEvents([makeEvent()], undefined, 'webdb_dump');
    const dumpSet = h.captured.set as Record<string, unknown>;
    for (const [key, col] of [['url', 'url'], ['lang', 'lang'], ['availableLangs', 'available_langs'], ['bodytext', 'bodytext']]) {
      expect(render(dumpSet[key])).toBe(`excluded.${col}`);
    }
  });

  it('bodytext löst vorläufig keine Neubewertung aus (BODYTEXT_RESCORE)', async () => {
    expect(BODYTEXT_RESCORE).toBe('never');
    const rescoreSql = async (opts?: Parameters<typeof upsertEvents>[3]) => {
      h.setReturning([{ inserted: false }]);
      await upsertEvents([makeEvent()], undefined, 'feed', opts);
      return new PgDialect().sqlToQuery((h.captured.set as Record<string, unknown>).eventScore as SQL).sql;
    };
    expect(await rescoreSql()).not.toContain('bodytext');
    expect(await rescoreSql({ bodytextRescore: 'changed' })).toContain('bodytext');
  });

  it('resolves the conflict on the webdb_uid unique key', async () => {
    h.setReturning([{ inserted: true }]);
    await upsertEvents([makeEvent()]);
    expect(h.captured.target).toBe(events.webdbUid);
  });
});

describe('upsertEvents — inserted/updated accounting (xmax = 0)', () => {
  it('counts xmax=0 rows as inserted and the rest as updated', async () => {
    h.setReturning([
      { inserted: true },
      { inserted: false },
      { inserted: true },
      { inserted: false },
      { inserted: false },
    ]);
    const res = await upsertEvents([
      makeEvent({ webdbUid: 1 }),
      makeEvent({ webdbUid: 2 }),
      makeEvent({ webdbUid: 3 }),
      makeEvent({ webdbUid: 4 }),
      makeEvent({ webdbUid: 5 }),
    ]);
    expect(res).toEqual({ imported: 2, updated: 3, restored: [] });
  });

  it('short-circuits on empty input without touching the database', async () => {
    const res = await upsertEvents([]);
    expect(res).toEqual({ imported: 0, updated: 0, restored: [] });
    expect(insertSpy).not.toHaveBeenCalled();
  });
});

// deleted/hidden (Fix 2026-12-03). Die SQL-Semantik prüft sync-smoke.test.ts
// gegen Postgres; hier nur der Vertrag der beiden Funktionen.
describe('TYPO3-Status: upsertEvents holt zurück, markWithdrawnEvents markiert', () => {
  const dialect = new PgDialect();
  const render = (v: unknown) => dialect.sqlToQuery(v as SQL);

  it('upsertEvents setzt typo3_state für Feed und Dump auf active', async () => {
    for (const source of ['feed', 'webdb_dump'] as const) {
      h.setReturning([{ inserted: false }]);
      await upsertEvents([makeEvent()], undefined, source);
      expect(render(h.captured.set?.typo3State).sql).toBe("'active'");
    }
  });

  it('upsertEvents meldet die vorher markierten uids als restored', async () => {
    h.setSelect([{ uid: 2 }]);
    h.setReturning([{ inserted: false }, { inserted: false }]);
    const res = await upsertEvents([makeEvent({ webdbUid: 1 }), makeEvent({ webdbUid: 2 })]);
    expect(res).toEqual({ imported: 0, updated: 2, restored: [2] });
  });

  it('markWithdrawnEvents trennt neu markiert, schon markiert und unbekannt', async () => {
    h.setSelect([
      { uid: 10, state: 'active' },
      { uid: 11, state: 'hidden' },
      { uid: 12, state: 'hidden' },
    ]);
    const res = await markWithdrawnEvents([
      { webdbUid: 10, state: 'hidden', title: 'Entwurf' },
      { webdbUid: 11, state: 'hidden', title: 'schon verborgen' },
      { webdbUid: 12, state: 'deleted', title: 'jetzt gelöscht' },
      { webdbUid: 13, state: 'deleted', title: 'test event' },
    ]);
    expect(res.marked.map((w) => w.webdbUid)).toEqual([10, 12]);
    expect(res.unchanged.map((w) => w.webdbUid)).toEqual([11]);
    expect(res.notCreated.map((w) => w.webdbUid)).toEqual([13]);

    // Nie ein INSERT: ein unbekanntes Event entsteht nicht.
    expect(insertSpy).not.toHaveBeenCalled();
    // Ein UPDATE je Zustand, nur bekannte uids, synced_at mitgestempelt.
    expect(h.updates).toHaveLength(2);
    const [hidden, deleted] = h.updates;
    expect(hidden.set.typo3State).toBe('hidden');
    expect(render(hidden.where).params).toEqual([10, 11]);
    expect(deleted.set.typo3State).toBe('deleted');
    expect(render(deleted.where).params).toEqual([12]);
    expect(hidden.set).toHaveProperty('syncedAt');
  });

  it('markWithdrawnEvents ohne touchSyncedAt schreibt nur echte Änderungen, ohne synced_at', async () => {
    h.setSelect([
      { uid: 10, state: 'active' },
      { uid: 11, state: 'hidden' },
    ]);
    await markWithdrawnEvents(
      [
        { webdbUid: 10, state: 'hidden', title: 'a' },
        { webdbUid: 11, state: 'hidden', title: 'b' },
      ],
      undefined,
      { touchSyncedAt: false },
    );
    expect(h.updates).toHaveLength(1);
    expect(h.updates[0].set).toEqual({ typo3State: 'hidden' });
    expect(render(h.updates[0].where).params).toEqual([10]);
  });

  it('markWithdrawnEvents ohne Eingabe fasst die DB nicht an', async () => {
    const res = await markWithdrawnEvents([]);
    expect(res).toEqual({ marked: [], unchanged: [], notCreated: [] });
    expect(updateSpy).not.toHaveBeenCalled();
  });
});
