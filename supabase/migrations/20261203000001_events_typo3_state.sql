-- TYPO3-Status eines Events: `deleted` und `hidden` aus dem Nachtexport.
--
-- Anlass (Befund 2026-11-26, Fix 2026-12-03): Seit dem Umstieg von
-- WebDB-Dumps auf den JSON-Export `event_news_grouped` hat der Import die
-- Felder `deleted` und `hidden` ignoriert. Der Dump-Pfad filtert sie an der
-- Quelle (`deleted = 0 AND hidden = 0`, lib/server/ingest/adapters/
-- typo3-events.ts), der Export liefert sie mit. Testevents und gelöschte
-- Kopien standen dadurch als normale Events in Liste, Kalender, Pool und
-- Bewertung: Stand 03.12. zwölf Zeilen, drei davon künftig (40501 und 40612
-- bewertet, 40706 im Pool).
--
-- Markieren statt löschen: Meldet der Feed ein bekanntes Event als deleted
-- oder hidden, bleibt die Zeile mit Bewertung, Entscheidung und Notizen
-- stehen und fällt nur aus Pool, Liste und Kalender. Liefert eine spätere
-- Quelle (Feed oder Dump) das Event wieder sichtbar, setzt upsertEvents den
-- Status zurück auf 'active'. Neue Datensätze mit deleted oder hidden legt der
-- Import gar nicht erst an (lib/server/events/sync.ts, markWithdrawnEvents).
--
--   'active'  = in TYPO3 sichtbar (deleted = 0, hidden = 0), der Normalfall
--   'hidden'  = in TYPO3 verborgen (hidden = 1, deleted = 0)
--   'deleted' = in TYPO3 gelöscht (deleted = 1, hidden egal)
--
-- Der Default macht alle Bestandszeilen zu 'active'. Die zwölf Altzeilen zieht
-- scripts/backfill-events-typo3-state.ts aus den Export-Archiven nach
-- (Trockenlauf vorab, Anwenden nur mit OK).
--
-- Die Pool-Views entstehen neu, mit Absicht per DROP + CREATE (Begründung in
-- 20260721000002): `SELECT *` friert die Spaltenliste ein. event_rescore_pool
-- bekommt die neue Bedingung, event_scoring_candidates erbt sie. Auf den
-- Views baut nichts weiter auf, deshalb kein CASCADE. Alles läuft in der
-- Migrations-Transaktion, Leser sehen die Views nie fehlen.
--
-- ROLLBACK (die Views zuerst, sie hängen an der Spalte):
--   DROP VIEW IF EXISTS event_scoring_candidates;
--   DROP VIEW IF EXISTS event_rescore_pool;
--   ALTER TABLE public.events DROP CONSTRAINT IF EXISTS events_typo3_state_check;
--   ALTER TABLE public.events DROP COLUMN IF EXISTS typo3_state;
--   CREATE VIEW event_rescore_pool AS
--     SELECT * FROM events e WHERE e.event_at >= now();
--   CREATE VIEW event_scoring_candidates AS
--     SELECT * FROM event_rescore_pool e WHERE e.event_score IS NULL;

ALTER TABLE public.events
  ADD COLUMN IF NOT EXISTS typo3_state text NOT NULL DEFAULT 'active';

-- Obere Schranke aus dem schreibenden Code (upsertEvents schreibt 'active',
-- markWithdrawnEvents und das Backfill-Skript 'hidden' und 'deleted').
ALTER TABLE public.events
  DROP CONSTRAINT IF EXISTS events_typo3_state_check;
ALTER TABLE public.events
  ADD CONSTRAINT events_typo3_state_check
  CHECK (typo3_state IN ('active', 'hidden', 'deleted'));

COMMENT ON COLUMN public.events.typo3_state IS
  'Status laut TYPO3-Export: active (sichtbar), hidden (verborgen) oder deleted (gelöscht). Nur active steht in Pool, Liste und Kalender. Der Feed markiert, ein späterer sichtbarer Datensatz aus Feed oder Dump setzt zurück auf active.';

DROP VIEW IF EXISTS event_scoring_candidates;
DROP VIEW IF EXISTS event_rescore_pool;

-- ---------------------------------------------------------------------------
-- 1. Pool: bewertbar, unabhängig davon ob schon bewertet
-- ---------------------------------------------------------------------------
CREATE VIEW event_rescore_pool AS
  SELECT *
  FROM events e
  WHERE e.event_at >= now()
    AND e.typo3_state = 'active';

COMMENT ON VIEW event_rescore_pool IS
  'DIE Menge grundsätzlich bewertbarer Events (künftige, in TYPO3 sichtbar: event_at >= now, typo3_state = active), OHNE die Offen-Bedingung. Basis von event_scoring_candidates und Gate des forceReanalyze-Pfades in lib/server/events/scoring-adapter.ts. Gegenstück zu publication_rescore_pool.';

-- ---------------------------------------------------------------------------
-- 2. Kandidaten = Pool + noch offen (Prädikat wortgleich zu 20260721000002)
-- ---------------------------------------------------------------------------
CREATE VIEW event_scoring_candidates AS
  SELECT *
  FROM event_rescore_pool e
  WHERE e.event_score IS NULL;

COMMENT ON VIEW event_scoring_candidates IS
  'DIE kanonische Menge bewertbarer Events (Relevanz-Scoring) = event_rescore_pool + event_score IS NULL. Spiegelt scripts/event-candidates.mjs und den Re-Score-Reset in lib/server/events/sync.ts upsertEvents. Konsumiert von lib/server/events/scoring-adapter.ts, lib/server/ingest/status.ts.';
