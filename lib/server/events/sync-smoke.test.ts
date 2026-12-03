import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { inArray, sql, TransactionRollbackError } from 'drizzle-orm';
import { db, events } from '@/lib/server/db';
import type { NormalizedEvent } from '@/lib/server/ingest/adapters/typo3-events';
import { runEventsImport } from '@/lib/server/ingest/run-events-import';
import { upsertEvents, type EventsDbExecutor } from './sync';
import { filtersForEventsTab, listEvents, listEventsInRange } from './list';

/**
 * Integrationstest für Bestandsschutz und Re-Score-Schutz in upsertEvents
 * gegen echtes Postgres: die SET-Ausdrücke (COALESCE, bodyKey, CASE) sind
 * SQL-Semantik, die der Mock in sync.test.ts nicht prüfen kann.
 *
 * Self-Skip wie apply-delta-smoke.test.ts: läuft nur, wenn DATABASE_URL auf
 * die lokale Dev-DB (Port 54422) zeigt. Alles läuft in EINER Transaktion, die
 * am Ende zurückgerollt wird; es bleibt keine Zeile stehen.
 */
const dbUrl = process.env.DATABASE_URL || '';
const isLocal = /(?:127\.0\.0\.1|localhost):54422\b/.test(dbUrl);

// Weit über allen realen TYPO3-uids, kollisionsfrei.
const B = 88_900_000;

const DAY = 86_400_000;
const FUTURE = new Date(Date.now() + 30 * DAY).toISOString();
const PAST = new Date(Date.now() - 30 * DAY).toISOString();

/** Der Eckdaten-Text, wie ihn Dump und Feed für GMI-Talks liefern. */
const GMI_BODY =
  'Date: 2026-12-01, Time: 11:30:00, Speaker: Linda Odenthal-Hesse,, Location: Max Perutz Labs SR 1 (6.501), Type: SFB "Meiosis" Talk';

function ev(uid: number, over: Partial<NormalizedEvent> = {}): NormalizedEvent {
  return {
    webdbUid: B + uid,
    title: `Smoke ${uid}`,
    teaser: null,
    bodytext: null,
    eventInformation: null,
    eventAt: FUTURE,
    eventEndAt: null,
    locationTitle: null,
    organizerTitle: null,
    institute: 'GMI',
    url: null,
    lang: null,
    availableLangs: [],
    ...over,
  };
}

/** Bestand: bewertete Zeile, wie sie ein früherer Lauf hinterlassen hat. */
const scored = { analysisStatus: 'analyzed', eventScore: 0.42, reasoning: 'in-chat', pitchSuggestion: 'Pitch' } as const;

async function seed(tx: EventsDbExecutor, rows: NormalizedEvent[], source: 'feed' | 'webdb_dump' = 'webdb_dump') {
  await tx.insert(events).values(rows.map((r) => ({ ...r, ...scored, discoveredVia: source })));
}

async function read(tx: EventsDbExecutor, uids: number[]) {
  const rows = await tx
    .select({
      uid: events.webdbUid,
      bodytext: events.bodytext,
      url: events.url,
      lang: events.lang,
      availableLangs: events.availableLangs,
      status: events.analysisStatus,
      score: events.eventScore,
      reasoning: events.reasoning,
    })
    .from(events)
    .where(inArray(events.webdbUid, uids.map((u) => B + u)));
  return new Map(rows.map((r) => [r.uid - B, r]));
}

/** Führt `fn` in einer Transaktion aus und rollt sie danach zurück. */
async function inRollback(fn: (tx: EventsDbExecutor) => Promise<void>) {
  try {
    await db.transaction(async (tx) => {
      await fn(tx);
      tx.rollback();
    });
  } catch (err) {
    if (!(err instanceof TransactionRollbackError)) throw err;
  }
}

describe.skipIf(!isLocal)('upsertEvents gegen Postgres (lokaler Stack)', () => {
  it('Feed: Bestandsschutz und Re-Score-Schutz für bodytext, url, lang', async () => {
    await inRollback(async (tx) => {
      await seed(tx, [
        // 1: Dump-Text mit Leerzeichen am Rand, Feed liefert ihn getrimmt.
        ev(1, { bodytext: ` ${GMI_BODY} ` }),
        // 2: bisher kein Text, Feed liefert den ersten.
        ev(2),
        // 3: echter neuer Text.
        ev(3, { bodytext: 'Alter Text.' }),
        // 4: Dump-Felder, die der Feed nicht kennt (www bis heute ohne bodytext).
        ev(4, { bodytext: '<p>Text aus dem Dump.</p>', url: 'https://www.oeaw.ac.at/x', lang: 'de', availableLangs: ['de', 'en'] }),
        // 5: HTML im Bestand, der Feed liefert denselben Text ohne Tags.
        ev(5, { bodytext: '<p>Ein <b>Vortrag</b> über Meiose.</p>' }),
        // 6: vergangenes Event mit neuem Text: Bewertung bleibt immer.
        ev(6, { bodytext: 'Alt.', eventAt: PAST }),
        // 7: Titeländerung löst wie bisher aus.
        ev(7, { bodytext: GMI_BODY }),
      ]);

      const res = await upsertEvents(
        [
          ev(1, { bodytext: GMI_BODY }),
          ev(2, { bodytext: GMI_BODY }),
          ev(3, { bodytext: 'Neuer Text.' }),
          ev(4),
          ev(5, { bodytext: 'Ein Vortrag über Meiose.' }),
          ev(6, { bodytext: 'Neu.', eventAt: PAST }),
          ev(7, { title: 'Neuer Titel', bodytext: GMI_BODY }),
        ],
        tx,
        'feed',
      );
      expect(res).toMatchObject({ imported: 0, updated: 7 });

      const r = await read(tx, [1, 2, 3, 4, 5, 6, 7]);
      // 1: Text bleibt wie gespeichert, Bewertung bleibt.
      expect(r.get(1)).toMatchObject({ bodytext: ` ${GMI_BODY} `, status: 'analyzed', score: 0.42 });
      // 2: Text kommt dazu, Bewertung bleibt.
      expect(r.get(2)).toMatchObject({ bodytext: GMI_BODY, status: 'analyzed', score: 0.42, reasoning: 'in-chat' });
      // 3: neuer Text ersetzt den alten, Bewertung bleibt (BODYTEXT_RESCORE 'never').
      expect(r.get(3)).toMatchObject({ bodytext: 'Neuer Text.', status: 'analyzed', score: 0.42, reasoning: 'in-chat' });
      // 4: nichts gelöscht, Bewertung bleibt.
      expect(r.get(4)).toMatchObject({
        bodytext: '<p>Text aus dem Dump.</p>',
        url: 'https://www.oeaw.ac.at/x',
        lang: 'de',
        availableLangs: ['de', 'en'],
        status: 'analyzed',
        score: 0.42,
      });
      // 5: gleicher Text in anderer Form: HTML bleibt, Bewertung bleibt.
      expect(r.get(5)).toMatchObject({ bodytext: '<p>Ein <b>Vortrag</b> über Meiose.</p>', status: 'analyzed', score: 0.42 });
      // 6: vergangen: Text aktualisiert, Bewertung bleibt.
      expect(r.get(6)).toMatchObject({ bodytext: 'Neu.', status: 'analyzed', score: 0.42 });
      // 7: Titel geändert: zurückgesetzt wie bisher.
      expect(r.get(7)).toMatchObject({ status: 'pending', score: null });
    });
  });

  it('Feed: derselbe Export zweimal ändert nichts mehr', async () => {
    await inRollback(async (tx) => {
      await seed(tx, [ev(11, { bodytext: ` ${GMI_BODY} `, url: 'https://www.oeaw.ac.at/y', lang: 'en' })]);
      const batch = [ev(11, { bodytext: GMI_BODY })];
      await upsertEvents(batch, tx, 'feed');
      await upsertEvents(batch, tx, 'feed');
      expect((await read(tx, [11])).get(11)).toMatchObject({
        bodytext: ` ${GMI_BODY} `,
        url: 'https://www.oeaw.ac.at/y',
        lang: 'en',
        status: 'analyzed',
        score: 0.42,
      });
    });
  });

  it('Dump bleibt maßgeblich: überschreibt die Felder, Neubewertung nur bei echter Textänderung', async () => {
    await inRollback(async (tx) => {
      await seed(
        tx,
        [
          ev(21, { bodytext: ` ${GMI_BODY} `, url: 'https://www.oeaw.ac.at/z', lang: 'de', availableLangs: ['de'] }),
          ev(22, { bodytext: 'Bisheriger Text.' }),
          ev(23),
        ],
        'feed',
      );
      await upsertEvents(
        [
          ev(21, { bodytext: GMI_BODY }),
          ev(22, { bodytext: 'Ganz anderer Text.' }),
          ev(23, { bodytext: 'Erster Text aus dem Dump.' }),
        ],
        tx,
        'webdb_dump',
      );
      const r = await read(tx, [21, 22, 23]);
      // Dump-Werte gelten; keine Neubewertung (BODYTEXT_RESCORE 'never').
      expect(r.get(21)).toMatchObject({ bodytext: GMI_BODY, url: null, lang: null, availableLangs: [], status: 'analyzed', score: 0.42 });
      expect(r.get(22)).toMatchObject({ bodytext: 'Ganz anderer Text.', status: 'analyzed', score: 0.42 });
      expect(r.get(23)).toMatchObject({ bodytext: 'Erster Text aus dem Dump.', status: 'analyzed', score: 0.42 });
    });
  });

  it('Feed und Dump holen ein markiertes Event zurück und melden es als restored', async () => {
    await inRollback(async (tx) => {
      await seed(tx, [ev(41), ev(42)], 'feed');
      await tx.execute(sql`UPDATE events SET typo3_state = 'hidden' WHERE webdb_uid = ${B + 41}`);
      await tx.execute(sql`UPDATE events SET typo3_state = 'deleted' WHERE webdb_uid = ${B + 42}`);

      const feedRes = await upsertEvents([ev(41)], tx, 'feed');
      const dumpRes = await upsertEvents([ev(42)], tx, 'webdb_dump');
      expect(feedRes.restored).toEqual([B + 41]);
      expect(dumpRes.restored).toEqual([B + 42]);

      const states = await tx.execute<{ webdb_uid: number; typo3_state: string; event_score: number }>(
        sql`SELECT webdb_uid, typo3_state, event_score FROM events WHERE webdb_uid IN (${B + 41}, ${B + 42}) ORDER BY webdb_uid`,
      );
      // Zurück, mit Bewertung (Inhalt unverändert, kein Re-Score).
      expect([...states]).toEqual([
        { webdb_uid: B + 41, typo3_state: 'active', event_score: 0.42 },
        { webdb_uid: B + 42, typo3_state: 'active', event_score: 0.42 },
      ]);
      // Ein zweiter Lauf meldet nichts mehr.
      expect((await upsertEvents([ev(41)], tx, 'feed')).restored).toEqual([]);
    });
  });

  // Zuschaltbar für später: dieselben Fälle mit den beiden anderen Stufen.
  it.each([
    ['changed', { first: 'analyzed', changed: 'pending', form: 'analyzed' }],
    ['changed_or_first', { first: 'pending', changed: 'pending', form: 'analyzed' }],
  ] as const)('BODYTEXT_RESCORE %s: erster Text, neuer Text, nur andere Form', async (mode, expected) => {
    await inRollback(async (tx) => {
      await seed(tx, [ev(31), ev(32, { bodytext: 'Alter Text.' }), ev(33, { bodytext: ` ${GMI_BODY} ` })]);
      await upsertEvents(
        [ev(31, { bodytext: GMI_BODY }), ev(32, { bodytext: 'Neuer Text.' }), ev(33, { bodytext: GMI_BODY })],
        tx,
        'feed',
        { bodytextRescore: mode },
      );
      const r = await read(tx, [31, 32, 33]);
      expect(r.get(31)!.status).toBe(expected.first);
      expect(r.get(32)!.status).toBe(expected.changed);
      expect(r.get(33)!.status).toBe(expected.form);
    });
  });
});

/**
 * deleted/hidden im Nachtexport (Fix 2026-12-03), durch den ganzen Pfad: Export
 * → runEventsImport (Adapter, Upsert, Markieren, Journal in einer
 * Transaktion) → Pool-Views, Liste, Kalender. Läuft nur über APIs, die es vor
 * dem Fix schon gab; mit dem alten Code scheitert der Test deshalb an den
 * Aussagen, nicht an einem fehlenden Import.
 *
 * Der Runner öffnet seine eigene Transaktion, ein Rollback wie oben geht
 * nicht. Stattdessen eigene uids (B + 100…) und Export-Zeitstempel im Jahr 2099,
 * vorher und nachher gelöscht.
 */
describe.skipIf(!isLocal)('Nachtimport gegen Postgres: deleted/hidden', () => {
  const TS_BASE = 4_100_000_000;
  let ts = TS_BASE;
  const START = Math.floor((Date.now() + 30 * DAY) / 1000);

  type Raw = Record<string, unknown>;
  /** Ein Datensatz in der Form des Exports vom 2026-12-02 (15 Felder). */
  const raw = (uid: number, over: Raw = {}): Raw => ({
    uid: B + uid,
    pid: 4711,
    title: `Smoke ${uid}`,
    datetime: START,
    event_end: 0,
    full_day: 0,
    organizer_simple: null,
    location_simple: 'Festsaal',
    teaser: null,
    path_segment: `smoke-${uid}`,
    event_information: null,
    bodytext: '<p>Text.</p>',
    suggest_for_oeaw_web_calendar: 0,
    deleted: 0,
    hidden: 0,
    ...over,
  });
  const night = (records: Raw[]) =>
    runEventsImport({
      json: {
        meta: { generated_at_timestamp: ++ts, generated_at_readable: `smoke ${ts}` },
        data: { ACDH: { events: records } },
      },
      sourceLabel: 'sync-smoke',
    });

  const uidsIn = (n: number[]) => n.map((u) => B + u);
  const back = (rows: Iterable<{ webdb_uid: number }>) =>
    [...rows].map((r) => r.webdb_uid - B).sort((a, b) => a - b);

  async function existing(n: number[]) {
    return back(await db.execute<{ webdb_uid: number }>(
      sql`SELECT webdb_uid FROM events WHERE webdb_uid = ANY(${sql.param(uidsIn(n))}::int[])`,
    ));
  }
  async function inView(view: 'event_scoring_candidates' | 'event_rescore_pool', n: number[]) {
    return back(await db.execute<{ webdb_uid: number }>(
      sql`SELECT webdb_uid FROM ${sql.raw(view)} WHERE webdb_uid = ANY(${sql.param(uidsIn(n))}::int[])`,
    ));
  }
  async function inList(n: number[]) {
    const { events: rows } = await listEvents(filtersForEventsTab('upcoming', { includeMainNews: true }));
    return back(rows.filter((e) => uidsIn(n).includes(e.webdb_uid)));
  }
  async function inCalendar(n: number[]) {
    const window = {
      fromInstant: new Date(Date.now() + 20 * DAY).toISOString(),
      toInstant: new Date(Date.now() + 40 * DAY).toISOString(),
    };
    const { events: rows } = await listEventsInRange(window, 'upcoming', { includeMainNews: true });
    return back(rows.filter((e) => uidsIn(n).includes(e.webdb_uid)));
  }
  async function report(generatedAt: number) {
    const [row] = await db.execute<{ report: Record<string, unknown> }>(
      sql`SELECT report FROM ingest_runs WHERE feed = 'event_news_grouped' AND generated_at_timestamp = ${generatedAt}`,
    );
    return row?.report ?? {};
  }
  async function cleanup() {
    await db.execute(sql`DELETE FROM events WHERE webdb_uid BETWEEN ${B + 100} AND ${B + 999}`);
    await db.execute(
      sql`DELETE FROM ingest_runs WHERE feed = 'event_news_grouped' AND generated_at_timestamp BETWEEN ${TS_BASE} AND ${TS_BASE + 999}`,
    );
  }
  beforeAll(cleanup);
  afterAll(cleanup);

  it('legt neue gelöschte oder verborgene Datensätze nicht an, auch mit Flags als String', async () => {
    const r = await night([
      raw(101),
      raw(102, { title: 'test event', deleted: 1 }),
      raw(103, { title: 'Entwurf', hidden: '1' }),
      raw(104, { title: 'Kopie', deleted: '1', hidden: '1' }),
    ]);
    expect(r.status).toBe('applied');
    expect(await existing([101, 102, 103, 104])).toEqual([101]);
    expect(await inView('event_scoring_candidates', [101, 102, 103, 104])).toEqual([101]);
    expect(await report(ts)).toMatchObject({
      imported: 1,
      parsed: 4,
      withdrawn: [
        { uid: B + 102, state: 'deleted', action: 'not_created', title: 'test event' },
        { uid: B + 103, state: 'hidden', action: 'not_created', title: 'Entwurf' },
        { uid: B + 104, state: 'deleted', action: 'not_created', title: 'Kopie' },
      ],
    });
  });

  it('markiert ein bekanntes Event, statt es zu löschen, und holt es mit einem sichtbaren Datensatz zurück', async () => {
    // Nacht 1: zwei sichtbare Events. 112 wird danach in-chat bewertet und gepitcht.
    await night([raw(111), raw(112)]);
    await db.execute(sql`
      UPDATE events SET event_score = 0.473, analysis_status = 'analyzed',
             reasoning = 'in-chat', decision = 'pitch'
       WHERE webdb_uid = ${B + 112}`);
    expect(await inView('event_scoring_candidates', [111, 112])).toEqual([111]);
    expect(await inList([111, 112])).toEqual([111, 112]);
    expect(await inCalendar([111, 112])).toEqual([111, 112]);

    // Nacht 2: der Export liefert beide noch einmal, zurückgezogen.
    const r2 = await night([raw(111, { hidden: 1 }), raw(112, { deleted: '1' })]);
    expect(r2.status).toBe('applied');
    expect(await existing([111, 112])).toEqual([111, 112]);
    expect(await inView('event_scoring_candidates', [111, 112])).toEqual([]);
    expect(await inView('event_rescore_pool', [111, 112])).toEqual([]);
    expect(await inList([111, 112])).toEqual([]);
    expect(await inCalendar([111, 112])).toEqual([]);
    const kept = await db.execute<Record<string, unknown>>(sql`
      SELECT webdb_uid, typo3_state, event_score, reasoning, decision
        FROM events WHERE webdb_uid IN (${B + 111}, ${B + 112}) ORDER BY webdb_uid`);
    expect([...kept]).toEqual([
      { webdb_uid: B + 111, typo3_state: 'hidden', event_score: null, reasoning: null, decision: 'undecided' },
      { webdb_uid: B + 112, typo3_state: 'deleted', event_score: 0.473, reasoning: 'in-chat', decision: 'pitch' },
    ]);
    expect(await report(ts)).toMatchObject({
      imported: 0,
      updated: 0,
      parsed: 2,
      withdrawn: [
        { uid: B + 111, state: 'hidden', action: 'marked' },
        { uid: B + 112, state: 'deleted', action: 'marked' },
      ],
    });

    // Nacht 3: derselbe Export-Inhalt noch einmal ändert nichts.
    await night([raw(111, { hidden: 1 }), raw(112, { deleted: '1' })]);
    expect((await report(ts)).withdrawn).toMatchObject([
      { uid: B + 111, action: 'unchanged' },
      { uid: B + 112, action: 'unchanged' },
    ]);

    // Nacht 4: beide wieder sichtbar. 111 ist zurück im Pool, 112 behält Bewertung und Pitch.
    await night([raw(111), raw(112)]);
    expect(await inView('event_scoring_candidates', [111, 112])).toEqual([111]);
    expect(await inView('event_rescore_pool', [111, 112])).toEqual([111, 112]);
    expect(await inList([111, 112])).toEqual([111, 112]);
    expect(await inCalendar([111, 112])).toEqual([111, 112]);
    const restored = await db.execute<Record<string, unknown>>(sql`
      SELECT webdb_uid, typo3_state, event_score, decision
        FROM events WHERE webdb_uid IN (${B + 111}, ${B + 112}) ORDER BY webdb_uid`);
    expect([...restored]).toEqual([
      { webdb_uid: B + 111, typo3_state: 'active', event_score: null, decision: 'undecided' },
      { webdb_uid: B + 112, typo3_state: 'active', event_score: 0.473, decision: 'pitch' },
    ]);
    expect(await report(ts)).toMatchObject({ updated: 2, restored: [B + 111, B + 112] });
  });

  it('meldet unbekannte Exportfelder im Journal und übernimmt den Rest', async () => {
    const r = await night([raw(121, { url: 'https://www.oeaw.ac.at/x', sys_language_uid: 1 })]);
    expect(r.status).toBe('applied');
    expect(await existing([121])).toEqual([121]);
    expect(await report(ts)).toMatchObject({ unknown_fields: ['sys_language_uid', 'url'] });
  });
});
