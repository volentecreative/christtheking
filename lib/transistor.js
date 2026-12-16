/**
 * Transistor → Webflow metadata.
 *
 * Transistor show 85309 was built from the worship service guides, so its
 * title, date (the service Sunday) and speaker are correct. YouTube's are not:
 * upload dates trail the service by up to months, titles need cleaning, and the
 * speaker is guessed. So Transistor owns these Media fields, and YouTube only
 * fills them while no episode matches yet.
 *
 * `metadata-source` on each Media item records who set them:
 *   youtube     created from YouTube, upgraded to Transistor once it matches
 *   transistor  set from Transistor; never rewritten
 *   manual      set by hand; never rewritten
 *   (empty)     treated as manual, so items fixed before this field existed stay put
 */

const API = 'https://api.transistor.fm/v1';

export const SOURCE_FIELD = 'metadata-source';
export const SOURCES = { youtube: 'youtube', transistor: 'transistor', manual: 'manual' };

/** Fields Transistor owns. YouTube may only write them on a `youtube` item. */
export const OWNED_FIELDS = ['name', 'date', 'speaker-s', 'speaker-text', 'audio-url'];

export const DURATION_TOLERANCE_SECONDS = 5;

export function sourceOf(fieldData = {}) {
  return String(fieldData[SOURCE_FIELD] || '').trim() || SOURCES.manual;
}

/* ------------------------------------------------------------------ *
 * API
 * ------------------------------------------------------------------ */

/** Every published episode of the show, all pages. */
export async function fetchTransistorEpisodes(apiKey, showId, { fetchImpl = fetch } = {}) {
  const pages = [];
  for (let page = 1; ; page++) {
    const url =
      `${API}/episodes?show_id=${encodeURIComponent(showId)}` +
      `&pagination[page]=${page}&pagination[per]=100`;
    const response = await fetchImpl(url, { headers: { 'x-api-key': apiKey } });
    if (!response.ok) throw new Error(`Transistor episodes failed: HTTP ${response.status}`);
    const body = await response.json();
    pages.push(body);
    const totalPages = (body.meta && body.meta.totalPages) || 1;
    if (page >= totalPages || !(body.data || []).length) break;
  }
  return parseTransistorEpisodes(pages);
}

/** JSON:API pages → flat episodes. Drafts and scheduled episodes are left out. */
export function parseTransistorEpisodes(pages) {
  return pages
    .flatMap((page) => page.data || [])
    .map((entry) => ({ id: String(entry.id), ...(entry.attributes || {}) }))
    .filter((a) => !a.status || a.status === 'published')
    .map((a) => ({
      id: a.id,
      title: String(a.title || '').trim(),
      author: String(a.author || '').trim(),
      publishedAt: a.published_at || null,
      durationSeconds: Number(a.duration) || 0,
      audioUrl: a.media_url || null,
      videoUrl: a.video_url || null,
    }));
}

/* ------------------------------------------------------------------ *
 * Matching
 * ------------------------------------------------------------------ */

const DAY_MS = 86_400_000;

function dayDistance(a, b) {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isNaN(ta) || Number.isNaN(tb)) return Infinity;
  return Math.abs(Math.round((ta - tb) / DAY_MS));
}

/**
 * Find the episode for one Media item (its fieldData).
 *   1. the episode's video_url contains the item's youtube-video-id
 *   2. else duration within 5s; several that close → the same or closest date
 *   3. else no match, with a reason for the review log
 * An episode whose video_url names a different video is never a duration match.
 */
export function matchEpisode(fieldData, episodes, { tolerance = DURATION_TOLERANCE_SECONDS } = {}) {
  const videoId = String(fieldData['youtube-video-id'] || '').trim();

  if (videoId) {
    const linked = episodes.find((ep) => ep.videoUrl && ep.videoUrl.includes(videoId));
    if (linked) return { episode: linked, basis: 'video' };
  }

  const duration = Number(fieldData['duration-seconds']) || 0;
  if (!duration) return { episode: null, reason: 'no duration to match on' };

  const close = episodes.filter(
    (ep) =>
      !ep.videoUrl &&
      ep.durationSeconds &&
      Math.abs(ep.durationSeconds - duration) <= tolerance
  );
  if (!close.length) return { episode: null, reason: `no episode within ${tolerance}s of ${duration}s` };
  if (close.length === 1) return { episode: close[0], basis: 'duration' };

  const ranked = close
    .map((ep) => ({ ep, days: dayDistance(ep.publishedAt, fieldData.date) }))
    .sort((a, b) => a.days - b.days);
  if (ranked[0].days === Infinity || ranked[0].days === ranked[1].days) {
    return {
      episode: null,
      reason: `${close.length} episodes within ${tolerance}s and no date to tell them apart: ` +
        close.map((ep) => `"${ep.title}"`).join(', '),
    };
  }
  return { episode: ranked[0].ep, basis: 'duration+date' };
}

/**
 * Match every item, then make sure no episode lands on two items. An episode
 * linked by video id keeps that item; anyone else who reached it by duration
 * loses it. Two duration-only claims on one episode are both dropped.
 * Returns Map(itemId → { episode, basis } | { episode: null, reason }).
 */
export function matchAll(items, episodes, options) {
  const results = new Map(items.map((item) => [item.id, matchEpisode(item.fieldData, episodes, options)]));

  const claims = new Map();
  for (const [itemId, result] of results) {
    if (!result.episode) continue;
    if (!claims.has(result.episode.id)) claims.set(result.episode.id, []);
    claims.get(result.episode.id).push(itemId);
  }

  const byId = new Map(items.map((item) => [item.id, item]));
  const nameOf = (id) => byId.get(id).fieldData.name || id;
  for (const itemIds of claims.values()) {
    if (itemIds.length < 2) continue;
    const episode = results.get(itemIds[0]).episode;
    const byVideo = itemIds.filter((id) => results.get(id).basis === 'video');
    // No video link: the item dated strictly closest to the episode keeps it.
    const ranked = itemIds
      .map((id) => ({ id, days: dayDistance(episode.publishedAt, byId.get(id).fieldData.date) }))
      .sort((a, b) => a.days - b.days);
    const keeper =
      byVideo.length === 1 ? byVideo[0]
        : !byVideo.length && ranked[0].days < ranked[1].days ? ranked[0].id
          : null;
    for (const id of itemIds) {
      if (id === keeper) continue;
      const others = itemIds.filter((other) => other !== id).map((other) => `"${nameOf(other)}"`);
      results.set(id, {
        episode: null,
        reason: `"${results.get(id).episode.title}" also matches ${others.join(', ')}`,
      });
    }
  }
  return results;
}

/* ------------------------------------------------------------------ *
 * Field values
 * ------------------------------------------------------------------ */

/**
 * The Media fields an episode sets. `speaker` is null when no Contributor's
 * name equals the episode's author exactly; the caller then leaves the item
 * for review rather than writing a half-set speaker.
 */
export function episodeFields(episode, speakers = []) {
  const speaker = speakers.find((s) => s.name === episode.author) || null;
  return {
    speaker,
    fields: {
      name: episode.title,
      date: episode.publishedAt,
      'speaker-s': speaker ? [speaker.id] : [],
      'speaker-text': episode.author,
      'audio-url': episode.audioUrl,
    },
  };
}

function sameValue(field, a, b) {
  const empty = (v) => v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length);
  if (empty(a) || empty(b)) return empty(a) && empty(b);
  if (field === 'date') return Date.parse(a) === Date.parse(b);
  if (Array.isArray(a) || Array.isArray(b)) {
    return JSON.stringify([...[].concat(a)].sort()) === JSON.stringify([...[].concat(b)].sort());
  }
  return String(a).trim() === String(b).trim();
}

/** [{ field, from, to }] for every field in `desired` that differs from `current`. */
export function diffFields(desired, current = {}) {
  return Object.entries(desired)
    .filter(([field, value]) => !sameValue(field, value, current[field]))
    .map(([field, to]) => ({ field, from: current[field] ?? null, to }));
}

/**
 * What the sync should do with one existing item.
 *   { action: 'skip' }                         transistor/manual — never rewritten
 *   { action: 'review', reason }               youtube, but no confident match yet
 *   { action: 'upgrade', episode, changes, patch }
 */
export function planUpgrade(fieldData, match, speakers) {
  if (sourceOf(fieldData) !== SOURCES.youtube) return { action: 'skip' };
  if (!match || !match.episode) return { action: 'review', reason: (match && match.reason) || 'no match' };

  const { speaker, fields } = episodeFields(match.episode, speakers);
  if (!speaker) {
    return {
      action: 'review',
      reason: `no Contributor named "${match.episode.author}" (episode "${match.episode.title}")`,
    };
  }

  const desired = { ...fields, [SOURCE_FIELD]: SOURCES.transistor };
  const changes = diffFields(desired, fieldData);
  const patch = Object.fromEntries(changes.map((c) => [c.field, c.to]));
  return { action: 'upgrade', episode: match.episode, basis: match.basis, changes, patch };
}

/** One line per changed field, for --dry-run and --verbose output. */
export function describeChanges(changes) {
  const show = (v) => {
    if (v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length)) return '(empty)';
    if (typeof v === 'object' && !Array.isArray(v) && v.url) return v.url;
    const text = Array.isArray(v) ? v.join(', ') : String(v);
    return JSON.stringify(text.length > 80 ? `${text.slice(0, 77)}…` : text);
  };
  return changes.map((c) => `${c.field}: ${show(c.from)} → ${show(c.to)}`);
}
