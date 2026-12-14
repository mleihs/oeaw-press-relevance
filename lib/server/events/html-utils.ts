import 'server-only';
import sanitizeHtml from 'sanitize-html';
import {
  ANCHOR_ALLOWED_SCHEMES,
  anchorTransform,
  emptyAnchorFilter,
} from '@/lib/server/html-sanitize';
import { decodeHtmlBlock } from '@/lib/shared/html-utils';

// Server-side HTML helpers for the events feature. The strip-to-text path
// (formerly `stripHtmlToText`) lives in `lib/shared/html-utils.ts` as
// `decodeHtmlBlock` — same intent, broader entity support, sub/sup→Unicode,
// client-safe. This module keeps the sanitize path: the allow-list-based
// transform used to render TYPO3 RTE output via dangerouslySetInnerHTML on
// the event detail page. Stays server-only because `sanitize-html` is too
// heavy for the client bundle and the only consumer is an RSC.

/** The tags OEAW editors use in an event's TYPO3 RTE fields (`bodytext`,
 *  `event_information`): headings, paragraphs, lists, links, emphasis, and
 *  sub/sup for units and formulae ("5.000 m²"). Everything else is dropped;
 *  its text stays. */
const EVENT_RTE_TAGS = [
  'a', 'p', 'br', 'span',
  'h3', 'h4', 'h5', 'h6',
  'ul', 'ol', 'li',
  'strong', 'em', 'b', 'i',
  'sub', 'sup',
];

/** An href the browser can open from this app: one of the shared schemes.
 *  TYPO3-internal links (t3://page, t3://file), relative paths and
 *  fragments fail, and so does everything sanitize-html would reject. */
const OPENABLE_HREF = new RegExp(`^\\s*(?:${ANCHOR_ALLOWED_SCHEMES.join('|')}):`, 'i');

/** Server-side HTML safelist for `tx_news_domain_model_news.event_information`.
 *  Editors at OEAW author this field in the TYPO3 RTE; the allow-list
 *  covers the tags they actually use (headings, paragraphs, lists, links)
 *  and drops everything else. Links get `target="_blank" rel="noopener
 *  noreferrer"` forced so external clicks can't reach back into the app.
 *
 *  Detail page renders the result with `dangerouslySetInnerHTML` because
 *  the safelist has already cleared scripts, event handlers and
 *  `javascript:` URLs. Covered by html-utils.test.ts next to this file. */
export function sanitizeEventInformation(html: string): string {
  return sanitizeHtml(html, {
    allowedTags: EVENT_RTE_TAGS,
    // `target` and `rel` MUST be in this list — sanitize-html runs
    // transformTags BEFORE the attribute allow-list pass, so without them
    // here the `target=_blank rel=noopener noreferrer` we add below would
    // get silently dropped (caught by html-utils.test.ts).
    // Anchor policy is shared with the board sanitizer: lib/server/html-sanitize.ts.
    allowedAttributes: {
      a: ['href', 'class', 'target', 'rel'],
    },
    allowedSchemes: ANCHOR_ALLOWED_SCHEMES,
    transformTags: {
      a: anchorTransform,
    },
    // Also strips TYPO3-specific link schemes (t3://) the editor sometimes
    // leaves in download icons: without an allowed-scheme match the href is
    // already dropped, and the filter removes the empty `<a>` shell.
    exclusiveFilter: emptyAnchorFilter,
  });
}

/** Server-side HTML safelist for `tx_news_domain_model_news.bodytext`, the
 *  running text of an event. Since the export of 2026-12-02 the nightly feed
 *  carries it too: real announcements with bold labels, lists and links.
 *  Same tags as `sanitizeEventInformation`, with two differences:
 *  - A link the browser can't open (t3://page, t3://file, relative,
 *    javascript:) loses only the link: the anchor becomes a bare `<span>`
 *    and its text stays. In running text such links sit mid-sentence
 *    ("Programm", "Anmeldung"); dropping them along with their text, as the
 *    sidebar does for download icons, would tear holes into the sentence.
 *  - No `class` on links: TYPO3's `btn btn-primary` or `extern-icon` mean
 *    nothing in this app and could collide with its utility classes.
 *
 *  Returns null when no visible text is left (an empty RTE remainder such as
 *  `<p>&nbsp;</p>`), so the detail page can skip the card. Rendered there via
 *  `dangerouslySetInnerHTML`; covered by html-utils.test.ts. */
export function sanitizeEventBodytext(html: string | null): string | null {
  if (!html) return null;
  const clean = sanitizeHtml(html, {
    allowedTags: EVENT_RTE_TAGS,
    // target/rel: see sanitizeEventInformation (transformTags runs first).
    allowedAttributes: {
      a: ['href', 'target', 'rel'],
    },
    allowedSchemes: ANCHOR_ALLOWED_SCHEMES,
    transformTags: {
      a: (tagName, attribs) =>
        OPENABLE_HREF.test(attribs.href ?? '')
          ? anchorTransform(tagName, attribs)
          : { tagName: 'span', attribs: {} },
    },
  });
  return decodeHtmlBlock(clean) ? clean : null;
}
