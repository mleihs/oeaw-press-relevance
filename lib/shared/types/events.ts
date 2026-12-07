/** Events wire DTOs (Veranstaltungsbetrieb) — the event row and the
 *  score-weight configuration history. */

import type { Decision, EventLang, FlagNote } from './core';

/** Status eines Events laut TYPO3-Export (Spalte `typo3_state`, Migration
 *  20261203000001). 'active' = sichtbar; 'hidden' = in TYPO3 verborgen
 *  (`hidden = 1`); 'deleted' = gelöscht (`deleted = 1`, hidden egal). Nur
 *  'active' steht in Pool, Liste und Kalender. */
export type Typo3State = 'active' | 'hidden' | 'deleted';

/** Die beiden Zustände, mit denen der Feed ein Event zurückzieht. */
export type Typo3WithdrawnState = Exclude<Typo3State, 'active'>;

/** Wire DTO for an OeAW event (Veranstaltungsbetrieb). Drizzle-row → this shape
 *  via `eventRowToApi` in lib/server/events/to-api.ts; consumed by the /events
 *  RSC pages + client calendar/table. Parallel to `Publication`. */
export interface Event {
  id: string;
  webdb_uid: number;
  title: string;
  teaser: string | null;
  bodytext: string | null;
  event_information: string | null;
  event_at: string;
  event_end_at: string | null;
  location_title: string | null;
  organizer_title: string | null;
  institute: string | null;
  url: string | null;
  lang: EventLang | null;
  available_langs: EventLang[];
  decision: Decision;
  decided_at: string | null;
  flag_notes: FlagNote[];
  // LLM relevance analysis (Veranstaltungsbetrieb). Null until analyzed.
  analysis_status: 'pending' | 'analyzed' | 'failed' | null;
  event_score: number | null;
  public_appeal: number | null;
  scientific_significance: number | null;
  reach: number | null;
  timeliness: number | null;
  pitch_suggestion: string | null;
  suggested_angle: string | null;
  target_audience: string | null;
  reasoning: string | null;
  llm_model: string | null;
  analysis_cost: number | null;
  analyzed_at: string | null;
  synced_at: string;
  created_at: string;
  /** 'feed' = ueber den naechtlichen JSON-Export gekommen (Normalfall);
   *  'webdb_dump' = nur ueber einen WebDB-Dump gefunden, weil der Export den
   *  News-Ordner dieses Events nicht einsammelt. Liefert der Export es
   *  spaeter doch, faellt der Wert automatisch auf 'feed' zurueck. */
  discovered_via: 'feed' | 'webdb_dump';
  /** Laut TYPO3-Export; Liste und Kalender zeigen nur 'active', die
   *  Detailseite (per Link erreichbar) zeigt den Status an. */
  typo3_state: Typo3State;
}

// Event-score weighting (Settings → Bewertungs-Gewichtung). The four weights
// over the event sub-scores; the overall event_score is their weighted sum.
// Stored normalized (sum = 1) as an append-only history (latest = current).
export interface EventScoreWeights {
  public_appeal: number;
  scientific_significance: number;
  reach: number;
  timeliness: number;
}

export interface EventScoreWeightEntry extends EventScoreWeights {
  id: number;
  note: string | null;
  /** How many events were recomputed when this config was applied. */
  recomputed_count: number | null;
  created_at: string;
}
