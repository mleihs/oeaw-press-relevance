import { describe, it, expect } from 'vitest';
import {
  KNOWN_EVENT_FIELDS,
  normalizeJsonEvent,
  parseEventNewsGrouped,
  readTypo3Flag,
  typo3StateOf,
  type RawJsonEvent,
  type EventNewsGroupedExport,
} from './typo3-events-json';

function raw(over: Partial<RawJsonEvent> = {}): RawJsonEvent {
  return {
    uid: 35908,
    pid: 11130,
    title: 'Lysosomes at the crossroads of neurodegeneration',
    datetime: 1783407600, // 2026-07-07, the real GMI sample
    event_end: 0,
    full_day: 0,
    organizer_simple: 'Shyamal Mosalaganti',
    location_simple: 'Max Perutz Labs SR 1 (6.501)',
    teaser: null,
    path_segment: 'lysosomes-at-the-crossroads-of-neurodegeneration',
    event_information: null,
    ...over,
  };
}

describe('normalizeJsonEvent', () => {
  it('returns null when datetime is non-positive (skipped count)', () => {
    expect(normalizeJsonEvent(raw({ datetime: 0 }), 'GMI')).toBeNull();
    expect(normalizeJsonEvent(raw({ datetime: -1 }), 'GMI')).toBeNull();
  });

  it('maps the GMI sample to the NormalizedEvent shape', () => {
    const n = normalizeJsonEvent(raw(), 'GMI');
    expect(n).toEqual({
      webdbUid: 35908,
      title: 'Lysosomes at the crossroads of neurodegeneration',
      teaser: null,
      bodytext: null,
      eventInformation: null,
      eventAt: '2026-07-07T07:00:00.000Z',
      eventEndAt: null, // event_end 0 → null
      locationTitle: 'Max Perutz Labs SR 1 (6.501)',
      organizerTitle: 'Shyamal Mosalaganti',
      institute: 'GMI',
      url: null, // export has no externalurl/internalurl, path_segment is not faked
      lang: null, // export carries no sys_language_uid
      availableLangs: [],
    });
  });

  it('empty strings normalise to null; event_end>0 becomes a timestamp', () => {
    const n = normalizeJsonEvent(
      raw({ teaser: '', organizer_simple: '', location_simple: '', event_end: 1783411200 }),
      'GMI',
    );
    expect(n!.teaser).toBeNull();
    expect(n!.organizerTitle).toBeNull();
    expect(n!.locationTitle).toBeNull(); // no location_simple, no event_information
    expect(n!.eventEndAt).toBe('2026-07-07T08:00:00.000Z');
  });

  it('falls back to the event_information sidebar for the location', () => {
    const n = normalizeJsonEvent(
      raw({
        location_simple: null,
        event_information: '<p><strong>Ort:</strong> Festsaal, 1010 Wien</p>',
      }),
      'GMI',
    );
    expect(n!.locationTitle).toBe('Festsaal, 1010 Wien');
  });

  it('null institute stays null', () => {
    expect(normalizeJsonEvent(raw(), null)!.institute).toBeNull();
  });
});

describe('normalizeJsonEvent: bodytext (Export ab 2026-11-27, zuerst wwwt1)', () => {
  // Echtes Beispiel aus https://wwwt1.oeaw.ac.at/fileadmin/exports/event_news_grouped.json
  // vom 2026-11-27 03:00:09: reiner Text, Leerzeichen am Rand, das doppelte
  // Komma kommt so aus TYPO3.
  const WWWT1_BODY =
    ' Date: 2026-12-01, Time: 11:30:00, Speaker: Linda Odenthal-Hesse,, Location: Max Perutz Labs SR 1 (6.501), Type: SFB "Meiosis" Talk, Institute: Max-Planck-Institut für Evolutionsbiologie, Host: Irene Thiemann-Boege ';

  it('übernimmt den Text getrimmt, sonst unverändert', () => {
    const n = normalizeJsonEvent(
      raw({ uid: 40267, title: 'PRDM9, Small RNAs, and the Evolutionary Control of Meiotic Recombination', bodytext: WWWT1_BODY }),
      'GMI',
    );
    expect(n!.bodytext).toBe(WWWT1_BODY.trim());
    expect(n!.bodytext!.startsWith('Date: 2026-12-01')).toBe(true);
    expect(n!.bodytext).toContain('Linda Odenthal-Hesse,, Location');
  });

  it('fehlendes Feld (www bis heute), null und Leerraum werden null', () => {
    expect(normalizeJsonEvent(raw(), 'GMI')!.bodytext).toBeNull();
    expect(normalizeJsonEvent(raw({ bodytext: null }), 'GMI')!.bodytext).toBeNull();
    expect(normalizeJsonEvent(raw({ bodytext: '  \n ' }), 'GMI')!.bodytext).toBeNull();
  });

  it('parst den wwwt1-Export mit 15 Feldern wie bisher', () => {
    const ev = (uid: number, datetime: number) => ({
      ...raw({ uid, datetime, bodytext: WWWT1_BODY }),
      deleted: 0,
      hidden: 0,
      suggest_for_oeaw_web_calendar: 0,
    });
    const r = parseEventNewsGrouped({
      meta: { generated_at_timestamp: 1795744809, generated_at_readable: '2026-11-27 03:00:09' },
      data: { GMI: { events: [ev(40267, 1796121000), ev(40268, 1797935400), ev(40269, 1800354600)] } },
    } as EventNewsGroupedExport);
    expect(r.events).toHaveLength(3);
    expect(r.events.every((e) => e.bodytext === WWWT1_BODY.trim())).toBe(true);
    expect(r.generatedAtTimestamp).toBe(1795744809);
    // Alle 15 Felder sind bekannt: nichts für den Ingest-Report.
    expect(r.unknownFields).toEqual([]);
    expect(r.unknownKeys).toEqual([]);
    expect(r.withdrawn).toEqual([]);
  });
});

describe('deleted/hidden (Fix 2026-12-03)', () => {
  it('liest die Flags als Zahl, String oder Boolean', () => {
    for (const v of [1, '1', ' 1 ', true, 'true', 'TRUE']) expect(readTypo3Flag(v)).toBe(true);
    for (const v of [0, '0', false, 'false', '', '  ', null, undefined]) expect(readTypo3Flag(v)).toBe(false);
  });

  it('meldet alles andere als unlesbar', () => {
    for (const v of [2, -1, '2', 'yes', 'ja', Number.NaN, {}, []]) expect(readTypo3Flag(v)).toBeNull();
  });

  it('deleted schlägt hidden, ohne Flag ist ein Datensatz sichtbar', () => {
    expect(typo3StateOf({ deleted: 1, hidden: 1 })).toEqual({ state: 'deleted', unreadable: false });
    expect(typo3StateOf({ deleted: 1, hidden: 0 })).toEqual({ state: 'deleted', unreadable: false });
    expect(typo3StateOf({ deleted: 0, hidden: 1 })).toEqual({ state: 'hidden', unreadable: false });
    expect(typo3StateOf({ deleted: '0', hidden: '0' })).toEqual({ state: 'active', unreadable: false });
    // Exporte vor November hatten nur 12 Felder, ohne deleted/hidden.
    expect(typo3StateOf({})).toEqual({ state: 'active', unreadable: false });
  });

  it('ein unlesbares Flag lässt den Datensatz durch wie vor dem Fix und wird gemeldet', () => {
    expect(typo3StateOf({ deleted: 'ja', hidden: 0 })).toEqual({ state: 'active', unreadable: true });
    // hidden ist lesbar und sagt 1: verborgen, auch wenn deleted unlesbar ist.
    expect(typo3StateOf({ deleted: 'ja', hidden: 1 })).toEqual({ state: 'hidden', unreadable: true });
  });

  const exp = (events: Array<Partial<RawJsonEvent> & Record<string, unknown>>): EventNewsGroupedExport =>
    ({
      meta: { generated_at_timestamp: 1796180400, generated_at_readable: '2026-12-03 03:00:00' },
      data: { ACDH: { events: events.map((e) => ({ ...raw(), deleted: 0, hidden: 0, ...e })) } },
    }) as EventNewsGroupedExport;

  it('trennt gelöschte und verborgene Datensätze ab, als Zahl wie als String', () => {
    const r = parseEventNewsGrouped(
      exp([
        { uid: 40700, title: 'Sichtbarer Vortrag' },
        { uid: 40344, title: 'test event', deleted: 1 },
        { uid: 40706, title: 'Verborgener Termin', hidden: '1' },
        { uid: 40800, title: 'Gelöscht als String', deleted: '1', hidden: '1' },
      ]),
    );
    expect(r.events.map((e) => e.webdbUid)).toEqual([40700]);
    expect(r.withdrawn).toEqual([
      { webdbUid: 40344, state: 'deleted', title: 'test event' },
      { webdbUid: 40706, state: 'hidden', title: 'Verborgener Termin' },
      { webdbUid: 40800, state: 'deleted', title: 'Gelöscht als String' },
    ]);
    expect(r.skipped).toBe(0);
    expect(r.unreadableFlags).toEqual([]);
  });

  it('ein zurückgezogener Datensatz braucht kein Startdatum', () => {
    const r = parseEventNewsGrouped(exp([{ uid: 9, datetime: 0, deleted: 1 }]));
    expect(r.withdrawn.map((w) => w.webdbUid)).toEqual([9]);
    expect(r.skipped).toBe(0);
  });

  it('dedupliziert über sichtbare und zurückgezogene Datensätze hinweg', () => {
    const r = parseEventNewsGrouped(
      exp([
        { uid: 7, title: 'zuerst sichtbar' },
        { uid: 7, title: 'dann gelöscht', deleted: 1 },
        { uid: 8, title: 'zuerst verborgen', hidden: 1 },
        { uid: 8, title: 'dann sichtbar' },
      ]),
    );
    expect(r.events.map((e) => [e.webdbUid, e.title])).toEqual([[7, 'zuerst sichtbar']]);
    expect(r.withdrawn.map((w) => [w.webdbUid, w.title])).toEqual([[8, 'zuerst verborgen']]);
    expect(r.duplicates).toBe(2);
  });

  it('listet uids mit unlesbaren Flags und übernimmt sie sichtbar', () => {
    const r = parseEventNewsGrouped(exp([{ uid: 5, deleted: 'yes' }]));
    expect(r.events.map((e) => e.webdbUid)).toEqual([5]);
    expect(r.unreadableFlags).toEqual([5]);
  });
});

describe('unbekannte Felder für den Ingest-Report', () => {
  it('kennt genau die 15 Felder des Exports vom 2026-12-02', () => {
    expect([...KNOWN_EVENT_FIELDS].sort()).toEqual([
      'bodytext', 'datetime', 'deleted', 'event_end', 'event_information', 'full_day',
      'hidden', 'location_simple', 'organizer_simple', 'path_segment', 'pid',
      'suggest_for_oeaw_web_calendar', 'teaser', 'title', 'uid',
    ]);
  });

  it('sammelt unbekannte Feldnamen aus allen Events, sortiert und ohne Doppel', () => {
    const r = parseEventNewsGrouped({
      data: {
        GMI: { events: [{ ...raw(), url: 'https://x', sys_language_uid: 0 }] },
        ACDH: { events: [{ ...raw({ uid: 2 }), url: 'https://y', image: 'a.jpg' }] },
      },
    } as unknown as EventNewsGroupedExport);
    expect(r.unknownFields).toEqual(['image', 'sys_language_uid', 'url']);
    // Die Events selbst laufen normal durch.
    expect(r.events).toHaveLength(2);
  });

  it('meldet fremde Struktur außerhalb der Events als Pfad', () => {
    const r = parseEventNewsGrouped({
      version: 2,
      meta: { generated_at_timestamp: 1, generated_at_readable: 'x', total: 3 },
      data: { GMI: { events: [raw()], news: [] }, IMBA: { items: [] } },
    } as unknown as EventNewsGroupedExport);
    expect(r.unknownKeys).toEqual(['data.*.items', 'data.*.news', 'meta.total', 'version']);
    expect(r.unknownFields).toEqual([]);
  });

  it('ein leerer Export (data: []) meldet nichts', () => {
    const r = parseEventNewsGrouped({ meta: {}, data: [] } as unknown as EventNewsGroupedExport);
    expect(r).toMatchObject({ unknownFields: [], unknownKeys: [], events: [], withdrawn: [] });
  });
});

describe('parseEventNewsGrouped', () => {
  const exp = (data: EventNewsGroupedExport['data']): EventNewsGroupedExport => ({
    meta: { generated_at_readable: '2026-06-26 03:05:58' },
    data,
  });

  it('groups events by institute key and reads meta', () => {
    const r = parseEventNewsGrouped(
      exp({ GMI: { events: [raw()] }, ACDH: { events: [raw({ uid: 2, title: 'B' })] } }),
    );
    expect(r.events.map((e) => e.webdbUid)).toEqual([35908, 2]);
    expect(r.events.map((e) => e.institute)).toEqual(['GMI', 'ACDH']);
    expect(r.institutes).toEqual(['GMI', 'ACDH']);
    expect(r.generatedAt).toBe('2026-06-26 03:05:58');
    expect(r.skipped).toBe(0);
    expect(r.duplicates).toBe(0);
  });

  it('surfaces meta.generated_at_timestamp as the ingest_runs cursor key', () => {
    const withTs: EventNewsGroupedExport = {
      meta: { generated_at_timestamp: 1752300000, generated_at_readable: '2026-07-16 06:00' },
      data: { GMI: { events: [raw()] } },
    };
    expect(parseEventNewsGrouped(withTs).generatedAtTimestamp).toBe(1752300000);
    // Fehlt der Zeitstempel im Feed → null (der Runner fällt dann auf 0 zurück).
    expect(parseEventNewsGrouped(exp({ GMI: { events: [raw()] } })).generatedAtTimestamp).toBeNull();
  });

  it('dedupes a webdb_uid that appears under two institutes (first wins)', () => {
    const r = parseEventNewsGrouped(
      exp({ GMI: { events: [raw({ uid: 7 })] }, IMBA: { events: [raw({ uid: 7 })] } }),
    );
    expect(r.events).toHaveLength(1);
    expect(r.events[0].institute).toBe('GMI');
    expect(r.duplicates).toBe(1);
  });

  it('counts non-positive datetimes as skipped', () => {
    const r = parseEventNewsGrouped(exp({ GMI: { events: [raw(), raw({ uid: 9, datetime: 0 })] } }));
    expect(r.events).toHaveLength(1);
    expect(r.skipped).toBe(1);
  });

  it('tolerates a bare-array institute group and missing data', () => {
    expect(parseEventNewsGrouped(exp({ GMI: [raw()] })).events).toHaveLength(1);
    expect(parseEventNewsGrouped({}).events).toEqual([]);
  });
});
