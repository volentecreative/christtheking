/**
 * Matching helpers for the CTK podcast sync (Apple Podcasts → Webflow Media).
 *
 * Pure and dependency-free so the matching can be tested offline against real
 * fixtures — which matters, because a bad match writes the wrong audio file
 * onto the wrong sermon.
 *
 * The primary key is DURATION, not title. Measured against the live data, the
 * podcast audio and the YouTube video differ by exactly 1 second every time
 * (YouTube rounds up), which makes duration a near-unique fingerprint. Titles
 * are unreliable here: YouTube says "Sing: Part 2 of 3 | Congregational Worship
 * - Part 6" where the podcast says "Andy Naselli - Sing: Part 2 of 3—Why Should
 * a Church Continually Sing the Psalms?". Dates drift too — the podcast
 * normalizes to Sunday 10:00 UTC while YouTube uses the real upload time.
 */

import { speakerText } from './parse.js';
import { SOURCES, sourceOf } from './transistor.js';

/** Podcast titles prefix sermons with the preacher, exhortations with "Exhortation". */
const GENERIC_PREFIXES = ['exhortation', 'sermon', 'sunday sermon'];

export function normalizeTitle(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/[’‘']/g, "'")
    .replace(/[—–]/g, '-')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9']+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Split a leading "Andy Naselli - " or "Exhortation - " off a podcast title.
 * Only strips a person's name when it matches a known speaker, so a title like
 * "Build and Fight - Part 2" keeps its words.
 */
export function splitPodcastTitle(title, speakerNames = []) {
  const raw = String(title || '').trim();
  const dash = raw.search(/\s[-–—]\s/);
  if (dash === -1) return { speaker: null, title: raw };

  const head = raw.slice(0, dash).trim();
  const tail = raw.slice(dash + 3).trim();
  const headNorm = normalizeTitle(head);

  if (GENERIC_PREFIXES.includes(headNorm)) return { speaker: null, title: tail };

  const speaker = findSpeaker(head, speakerNames);
  if (speaker) return { speaker, title: tail };

  return { speaker: null, title: raw };
}

/**
 * Pull the speaker out of an episode description. Since autumn 2026 the
 * podcast titles no longer lead with the preacher's name ("Andy Naselli - …");
 * the name moved into the description instead:
 *   "Sermon by Boaz Prince on 1 John 5:13–21, recorded on November 8, 2026."
 *   "Exhortation by Brad Brosius, recorded on November 8, 2026."
 * Resolved through findSpeaker, so an unknown name is never invented.
 */
export function speakerFromDescription(description, speakerNames = []) {
  const m = String(description || '').match(
    /^\s*(?:sermon|exhortation|message|teaching|talk)\s+by\s+(.+?)(?=\s+on\s|\s*,|\s+recorded\b|\s*[.\n]|$)/i
  );
  return m ? findSpeaker(m[1].trim(), speakerNames) : null;
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july',
  'august', 'september', 'october', 'november', 'december'];

/**
 * The Sunday a message was preached, from its episode description:
 *   "Sermon by Boaz Prince on Matthew 7:21–29, recorded on September 13, 2026."
 * Returns { day: 'YYYY-MM-DD', kind: 'sermon' | 'exhortation' | null } or null.
 */
export function recordedFromDescription(description) {
  const text = String(description || '');
  const m = text.match(/recorded on\s+([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})/i);
  if (!m) return null;
  const month = MONTHS.indexOf(m[1].toLowerCase());
  if (month === -1) return null;
  const day = `${m[3]}-${String(month + 1).padStart(2, '0')}-${String(Number(m[2])).padStart(2, '0')}`;
  const k = text.match(/^\s*(sermon|exhortation)\b/i);
  return { day, kind: k ? k[1].toLowerCase() : null };
}

/**
 * The date an item should carry, or null to leave it alone.
 *
 * `date` is fill-only because the worship guide, not YouTube, is its source of
 * truth: CTK uploads in batches, so the YouTube stamp can trail the service by
 * weeks. The podcast description now names the service date, so:
 *   - a blank date is filled with it;
 *   - a date LATER than the recording is an upload stamp, not a service date
 *     (nothing is uploaded before it is preached), and is corrected;
 *   - anything on or before the recording day is left alone, so a date set by
 *     hand from the worship guide is never touched;
 *   - so is any date on the hand-set convention (exactly 15:00 or 16:00 UTC),
 *     even a later one: a few hand-set dates disagree with the podcast by a
 *     week, and which side is right is a question for a person, not the sync.
 *     A YouTube stamp carries real seconds (07:45:18), so it is never mistaken
 *     for one.
 * The hour follows the convention already in the CMS: exhortation 15:00Z,
 * sermon 16:00Z, which keeps the exhortation listed first on its Sunday.
 */
export function correctedDate(current, description) {
  const rec = recordedFromDescription(description);
  if (!rec) return null;
  const want = `${rec.day}T${rec.kind === 'exhortation' ? '15' : '16'}:00:00.000Z`;
  if (!current) return want;
  if (/T1[56]:00:00(\.000)?Z$/.test(String(current))) return null;
  const currentDay = String(current).slice(0, 10);
  const nextDay = new Date(Date.parse(`${rec.day}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
  return currentDay > nextDay ? want : null;
}

/**
 * Resolve a name from a podcast title against the Speakers collection,
 * tolerating first-name variants: the podcast says "Clinton Manley" where the
 * CMS says "Clint Manley", and "Thomas Dodds" vs "Tom Dodds". Surnames must
 * match exactly and one first name must be a prefix of the other, so
 * "John Piper" never collapses into "James Piper".
 *
 * Returns the CANONICAL name as spelled in the collection, so the caller can
 * look up the record id with it.
 */
const NICKNAMES = [
  ['tom', 'thomas'], ['clint', 'clinton'], ['andy', 'andrew'], ['nate', 'nathan'],
  ['jim', 'james'], ['bob', 'rob', 'robert'], ['bill', 'will', 'william'],
  ['dave', 'david'], ['mike', 'michael'], ['chris', 'christopher'],
  ['dan', 'daniel'], ['joe', 'joseph'], ['matt', 'matthew'], ['nick', 'nicholas'],
  ['steve', 'stephen', 'steven'], ['tony', 'anthony'], ['ben', 'benjamin'],
  ['sam', 'samuel'], ['greg', 'gregory'], ['jon', 'jonathan'], ['ken', 'kenneth'],
  ['rick', 'richard'], ['ron', 'ronald'], ['josh', 'joshua'], ['zach', 'zachary'],
];

/** Do two first names refer to the same person? Prefix OR known nickname. */
function sameFirstName(a, b) {
  if (a === b) return true;

  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  if (shorter.length >= 3 && longer.startsWith(shorter)) return true;

  return NICKNAMES.some((group) => group.includes(a) && group.includes(b));
}

export function findSpeaker(candidate, speakerNames = []) {
  const norm = normalizeTitle(candidate);
  if (!norm) return null;

  const exact = speakerNames.find((name) => normalizeTitle(name) === norm);
  if (exact) return exact;

  const parts = norm.split(' ');
  if (parts.length < 2) return null;
  const first = parts[0];
  const last = parts[parts.length - 1];

  const variants = speakerNames.filter((name) => {
    const other = normalizeTitle(name).split(' ');
    if (other.length < 2) return false;
    if (other[other.length - 1] !== last) return false;

    return sameFirstName(first, other[0]);
  });

  return variants.length === 1 ? variants[0] : null;
}

/** Drop a YouTube-style " | Series - Part 4" suffix. */
export function stripSeriesSuffix(title) {
  const bar = String(title || '').indexOf('|');
  return bar === -1 ? String(title || '').trim() : String(title).slice(0, bar).trim();
}

/** Jaccard overlap of word sets — 0 to 1. Order-insensitive and length-tolerant. */
export function titleSimilarity(a, b) {
  return wordOverlap(titleWords(a), titleWords(b));
}

const titleWords = (title) => new Set(normalizeTitle(title).split(' ').filter(Boolean));

function wordOverlap(wordsA, wordsB) {
  if (!wordsA.size || !wordsB.size) return 0;

  let shared = 0;
  for (const word of wordsA) if (wordsB.has(word)) shared++;
  return shared / (wordsA.size + wordsB.size - shared);
}

const DAY = 86_400_000;

export function daysApart(a, b) {
  const timeA = new Date(a).getTime();
  const timeB = new Date(b).getTime();
  if (Number.isNaN(timeA) || Number.isNaN(timeB)) return Infinity;
  return Math.abs(timeA - timeB) / DAY;
}

export const MATCH_RULES = {
  durationSlackSeconds: 3, // observed delta is exactly 1s; 3s is generous
  dateWindowDays: 21, // podcast pubDate snaps to Sunday, YouTube is upload time
  titleFallbackSimilarity: 0.55, // only when duration can't decide
  titleCorroboration: 0.15, // a duration match still needs *some* word overlap
  // A duration match with a strong title but a FAR-APART date is still a match.
  // CTK bulk-uploaded its archive to YouTube on 2025-04-23, so 26 videos carry
  // that upload date while the podcast has the real preaching dates, years off.
  // Requiring a close date on every rule left all 26 unmatched.
  titleWithoutDate: 0.45,
};

/**
 * Match Webflow media items to podcast episodes.
 *
 * Returns { matches, ambiguous, unmatchedItems, unmatchedEpisodes }. Anything
 * the rules can't decide confidently lands in `ambiguous` rather than being
 * guessed — a wrong audio file on a sermon is worse than a blank field.
 */
export function matchEpisodes(items, episodes, { speakers = [], rules = MATCH_RULES } = {}) {
  const speakerNames = speakers.map((s) => s.name).filter(Boolean);

  const prepared = episodes.map((ep, index) => {
    const split = splitPodcastTitle(ep.title, speakerNames);
    const speaker = split.speaker || speakerFromDescription(ep.description, speakerNames);
    return { ...ep, index, speaker, cleanTitle: split.title };
  });
  // Titles and dates are prepared once per side, not once per pair: the pair
  // loop is items × episodes, and the Worker this runs in has a tight CPU budget.
  const epWords = prepared.map((ep) => titleWords(ep.cleanTitle));
  const epTimes = prepared.map((ep) => new Date(ep.date).getTime());

  const scored = [];

  for (const item of items) {
    const itemWords = titleWords(stripSeriesSuffix(item.title));
    const itemTime = new Date(item.date).getTime();
    const duration = Number(item.durationSeconds) || 0;

    for (let e = 0; e < prepared.length; e++) {
      const ep = prepared[e];
      const epDuration = Number(ep.durationSeconds) || 0;
      const durationDelta =
        duration && epDuration ? Math.abs(duration - epDuration) : Infinity;
      const dateDelta =
        Number.isNaN(itemTime) || Number.isNaN(epTimes[e]) ? Infinity : Math.abs(itemTime - epTimes[e]) / DAY;

      const durationHit = durationDelta <= rules.durationSlackSeconds;
      const dateHit = dateDelta <= rules.dateWindowDays;
      if (!durationHit && !dateHit) continue; // every rule needs one of the two

      const similarity = wordOverlap(itemWords, epWords[e]);

      let confidence = 0;
      let basis = null;

      if (durationHit && dateHit && similarity >= rules.titleCorroboration) {
        confidence = 4;
        basis = 'duration+date+title';
      } else if (durationHit && dateHit) {
        confidence = 3;
        basis = 'duration+date';
      } else if (durationHit && similarity >= rules.titleWithoutDate) {
        confidence = 2;
        basis = 'duration+title';
      } else if (dateHit && similarity >= rules.titleFallbackSimilarity) {
        confidence = 1;
        basis = 'date+title';
      }

      if (confidence) {
        scored.push({ item, ep, confidence, basis, durationDelta, dateDelta, similarity });
      }
    }
  }

  // Best-first, so a strong pairing claims both sides before a weaker one can.
  scored.sort(
    (a, b) =>
      b.confidence - a.confidence ||
      a.durationDelta - b.durationDelta ||
      b.similarity - a.similarity ||
      a.dateDelta - b.dateDelta
  );

  const matches = [];
  const takenItems = new Set();
  const takenEpisodes = new Set();
  const contested = [];

  for (const candidate of scored) {
    const itemKey = candidate.item.id;
    const epKey = candidate.ep.guid;

    if (takenItems.has(itemKey) || takenEpisodes.has(epKey)) {
      contested.push(candidate);
      continue;
    }
    takenItems.add(itemKey);
    takenEpisodes.add(epKey);
    matches.push(candidate);
  }

  // A loser only matters if BOTH of its sides ended up unmatched.
  const ambiguous = contested.filter(
    (c) => !takenItems.has(c.item.id) || !takenEpisodes.has(c.ep.guid)
  );

  return {
    matches,
    ambiguous,
    unmatchedItems: items.filter((i) => !takenItems.has(i.id)),
    unmatchedEpisodes: prepared.filter((e) => !takenEpisodes.has(e.guid)),
  };
}

/**
 * Apple identifies an episode ONLY by the `i` query param — the `id…` in the
 * path is the *show*. Stripping the query therefore leaves a URL that still
 * looks episode-specific, because the episode slug is right there in the path,
 * but silently resolves to the podcast's front page. Keep `i`; drop Apple's
 * `uo` analytics param.
 */
export function appleEpisodeUrl(trackViewUrl) {
  if (!trackViewUrl) return null;
  let url;
  try {
    url = new URL(trackViewUrl);
  } catch {
    return null;
  }
  const episodeId = url.searchParams.get('i');
  url.search = episodeId ? `i=${episodeId}` : '';
  return url.toString();
}

/** Apple's lookup payload → the episode shape the matcher wants. */
export function parseAppleEpisodes(payload) {
  const results = (payload && payload.results) || [];
  return results
    .filter((r) => r.wrapperType === 'podcastEpisode' && r.episodeGuid)
    .map((r) => ({
      guid: r.episodeGuid,
      title: r.trackName || '',
      date: r.releaseDate || null,
      durationSeconds: r.trackTimeMillis ? Math.round(r.trackTimeMillis / 1000) : null,
      appleUrl: appleEpisodeUrl(r.trackViewUrl),
      audioUrl: r.episodeUrl || null,
      description: r.description || r.shortDescription || '',
    }));
}

/** Spotify's show-episodes payload → the same shape. */
export function parseSpotifyEpisodes(pages) {
  const all = [];
  for (const page of pages || []) {
    for (const ep of (page && page.items) || []) {
      if (!ep) continue;
      all.push({
        guid: ep.id,
        title: ep.name || '',
        date: ep.release_date || null,
        durationSeconds: ep.duration_ms ? Math.round(ep.duration_ms / 1000) : null,
        spotifyUrl: (ep.external_urls && ep.external_urls.spotify) || null,
      });
    }
  }
  return all;
}

/* ------------------------------------------------------------------ *
 * Sources (plain fetch: shared by sync-podcast.js and the Worker)
 * ------------------------------------------------------------------ */

export async function fetchApple(podcastId) {
  const url =
    `https://itunes.apple.com/lookup?id=${podcastId}` +
    `&entity=podcastEpisode&limit=200&country=US`;
  // A plain User-Agent: Workers send none by default, which Apple may refuse.
  const response = await fetch(url, { headers: { 'User-Agent': 'ctk-media-sync/1.0' } });
  if (!response.ok) throw new Error(`Apple lookup failed: HTTP ${response.status}`);
  return parseAppleEpisodes(await response.json());
}

export async function fetchSpotify({ clientId, clientSecret, showId }) {
  const auth = btoa(`${clientId}:${clientSecret}`);
  const tokenResponse = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });
  if (!tokenResponse.ok) {
    throw new Error(`Spotify auth failed: HTTP ${tokenResponse.status} (check client id/secret)`);
  }
  const { access_token: accessToken } = await tokenResponse.json();

  const pages = [];
  let offset = 0;
  for (;;) {
    const url =
      `https://api.spotify.com/v1/shows/${showId}/episodes` +
      `?limit=50&offset=${offset}&market=US`;
    const page = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!page.ok) throw new Error(`Spotify episodes failed: HTTP ${page.status}`);
    const body = await page.json();
    pages.push(body);
    offset += (body.items || []).length;
    if (!body.next || !(body.items || []).length) break;
  }
  return parseSpotifyEpisodes(pages);
}

/** Spotify joins on the SAME duration fingerprint, against Apple's matched episodes. */
export function spotifyLinks(matches, spotifyEpisodes, speakers) {
  const byGuid = new Map();
  if (!spotifyEpisodes.length) return byGuid;
  const appleAsItems = matches.map((m) => ({
    id: m.ep.guid,
    title: m.ep.cleanTitle,
    durationSeconds: m.ep.durationSeconds,
    date: m.ep.date,
  }));
  for (const m of matchEpisodes(appleAsItems, spotifyEpisodes, { speakers }).matches) {
    byGuid.set(m.item.id, m.ep.spotifyUrl);
  }
  return byGuid;
}

const isEmpty = (v) =>
  v === null || v === undefined || (typeof v === 'string' && !v.trim()) ||
  (Array.isArray(v) && !v.length);

/** What one matched episode writes onto its Media item: { patch, speakerNote }. */
export function planPodcastPatch(match, { spotifyUrl, speakers = [], force = false, withSpeakers = true } = {}) {
  const data = match.item.raw.fieldData;
  const patch = {};
  // Date, speaker and audio belong to Transistor (sync-transistor.js) on any
  // item not still marked "youtube": this step never overwrites them there.
  const fromYoutube = sourceOf(data) === SOURCES.youtube;

  const wanted = {
    'distributor-episode-id': match.ep.guid,
    'apple-podcasts-episode-url': match.ep.appleUrl,
    'audio-url': match.ep.audioUrl,
    'spotify-episode-url': spotifyUrl || null,
  };

  for (const [field, value] of Object.entries(wanted)) {
    if (!value) continue;
    const current = data[field];
    if (field === 'audio-url' && !fromYoutube) continue;
    // A stored Apple URL with no `i` param is a casualty of the old
    // query-stripping bug — it points at the show, not the episode. Treat it
    // as empty so an ordinary run repairs it without needing --force.
    // Stale Apple URLs come in two shapes: the old query-stripped ones that
    // land on the show page, and the short `/podcast/id<show>?i=<ep>` form,
    // which works but loses the episode slug. Both get upgraded to Apple's
    // canonical URL without needing --force.
    const staleApple =
      field === 'apple-podcasts-episode-url' &&
      current &&
      (!/[?&]i=/.test(String(current)) || /\/podcast\/id\d+\?/.test(String(current)));
    if (isEmpty(current) || staleApple || (force && current !== value)) {
      patch[field] = value;
    }
  }

  // Date: fill a blank one, or replace a YouTube upload stamp that trails
  // the service (see correctedDate). A date on or before the recording day
  // was set by hand and is left alone.
  const fixedDate = fromYoutube && correctedDate(data.date, match.ep.description);
  if (fixedDate) patch.date = fixedDate;

  // Speaker: fill only when blank, never overwrite a human's choice.
  let speakerNote = '';
  if (fromYoutube && withSpeakers && match.ep.speaker && isEmpty(data['speaker-s'])) {
    const id = speakers.find((s) => s.name.toLowerCase() === match.ep.speaker.toLowerCase())?.id;
    if (id) {
      patch['speaker-s'] = [id];
      speakerNote = match.ep.speaker;
    } else {
      speakerNote = `MISSING SPEAKER RECORD: ${match.ep.speaker}`;
    }
  }

  // speaker-text is the card's rendering of speaker-s, so it follows whatever
  // speaker-s ends up as here — the id this run filled in, or the one already
  // on the item. Written only when it has drifted.
  const effectiveSpeakers = patch['speaker-s'] || data['speaker-s'];
  const wantText = speakerText(effectiveSpeakers, speakers);
  if (wantText !== (data['speaker-text'] || '')) patch['speaker-text'] = wantText;

  return { patch, speakerNote };
}
