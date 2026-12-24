/**
 * The whole sync, one pass, inside a Worker. Same rules as the CLI scripts,
 * built from the same lib/ planners:
 *
 *   1. YouTube   → new public uploads become Media items; items never synced get
 *                  their blanks filled (YouTube Data API instead of yt-dlp)
 *   2. Transistor → items marked "youtube" take Transistor's title, date, speaker
 *                  and audio once an episode matches
 *   3. Podcast   → Apple / Spotify links
 *   4. Speakers  → speaker-text follows speaker-s
 *   5. Markup    → flags live items missing what the page's video markup needs
 *
 * Transcripts are not here: captions need more than read-only YouTube access.
 * They come from local Whisper (import-transcripts.js).
 */

import ignoreList from '../../ignored-videos.json';
import {
  buildFieldData,
  buildUpdatePatch,
  needsWork,
  parseIgnoreList,
  planReconcile,
  slugify,
  uniqueSlug,
} from '../../lib/parse.js';
import { markupGaps } from '../../lib/markup.js';
import { fetchApple, fetchSpotify, matchEpisodes, planPodcastPatch, spotifyLinks } from '../../lib/podcast.js';
import { preferWebp } from '../../lib/thumbnail.js';
import {
  OWNED_FIELDS,
  SOURCE_FIELD,
  SOURCES,
  describeChanges,
  diffFields,
  episodeFields,
  fetchTransistorEpisodes,
  matchAll,
  matchEpisode,
  planUpgrade,
  sourceOf,
} from '../../lib/transistor.js';
import { WebflowClient } from '../../lib/webflow.js';
import { listUploads } from '../../lib/youtube-api.js';

const SERMON_MIN_SECONDS = 900;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The livestream Worker (ctk-live) holds the channel's Google sign-in and keeps
 * a fresh access token in its KV on every 5-minute check. Read it from there;
 * if it has lapsed, ask ctk-live for a status check (which refreshes it) and
 * read again. KV can take a moment to catch up, hence the waits.
 */
async function youtubeToken(env) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const cached = await env.LIVE_STATE.get('access_token', 'json');
    if (cached && cached.expires > Date.now() + 60_000) return cached.token;
    await env.LIVE.fetch('https://livestream.christtheking.build/status');
    await sleep(attempt ? 31_000 : 3_000);
  }
  throw new Error('No YouTube access token from ctk-live. Is livestream.christtheking.build/status healthy?');
}

export async function runSync(env, { dryRun = false } = {}) {
  const lines = [];
  const log = (m = '') => {
    lines.push(m);
    console.log(m);
  };
  const summary = { created: 0, filled: 0, upgraded: 0, podcast: 0, speakers: 0, review: 0, markup: 0, failed: 0 };
  const now = new Date().toISOString();
  const ids = {
    media: env.MEDIA_COLLECTION_ID,
    speakers: env.SPEAKERS_COLLECTION_ID,
    series: env.SERIES_COLLECTION_ID,
  };

  log(`CTK media sync, ${now}${dryRun ? ' (DRY RUN: nothing is written)' : ''}`);

  const webflow = new WebflowClient(env.WEBFLOW_API_TOKEN);
  const write = async (item, patch, label) => {
    if (dryRun) return true;
    try {
      if (item.isDraft) await webflow.updateDraftItem(ids.media, item.id, patch);
      else await webflow.updateLiveItem(ids.media, item.id, patch);
      return true;
    } catch (error) {
      summary.failed++;
      log(`  ✗ ${label}: ${error.message}`);
      return false;
    }
  };
  const showChanges = (changes) => describeChanges(changes).forEach((l) => log(`      ${l}`));

  // Without Transistor (or YouTube) the other steps still run: new items take YouTube's
  // values (marked "youtube") and get upgraded on a later run. The run still
  // counts as failed, so the alert goes out.
  const [mediaItems, speakerItems, seriesItems, episodes, youtubeAccess] = await Promise.all([
    webflow.listAllItems(ids.media),
    webflow.listAllItems(ids.speakers),
    webflow.listAllItems(ids.series),
    fetchTransistorEpisodes(env.TRANSISTOR_API_KEY, env.TRANSISTOR_SHOW_ID).catch((error) => {
      summary.failed++;
      log(`  ✗ Transistor unreadable, skipping its step: ${error.message}`);
      return null;
    }),
    youtubeToken(env).catch((error) => {
      summary.failed++;
      log(`  ✗ YouTube sign-in unavailable, skipping new videos: ${error.message}`);
      return null;
    }),
  ]);
  const speakers = speakerItems.map((s) => ({ id: s.id, name: s.fieldData.name }));
  const series = seriesItems.map((s) => ({ id: s.id, name: s.fieldData.name }));
  const ignored = parseIgnoreList(ignoreList);
  const byVideoId = new Map(mediaItems.map((i) => [i.fieldData['youtube-video-id'], i]));
  // Full details only for videos that are new or never synced.
  const uploads = youtubeAccess
    ? await listUploads(youtubeAccess, env.CHANNEL_ID, {
        wanted: (id) =>
          !ignored.has(id) && (!byVideoId.has(id) || needsWork(byVideoId.get(id), { transcripts: false })),
      }).catch((error) => {
        summary.failed++;
        log(`  ✗ YouTube unreadable, skipping new videos: ${error.message}`);
        return [];
      })
    : [];
  log(
    `Webflow ${mediaItems.length} items · YouTube ${uploads.length} new or unsynced · ` +
      `Transistor ${episodes ? episodes.length : 'unavailable'} episodes`
  );

  // --- 1. YouTube --------------------------------------------------------
  log('\n[YouTube]');
  const takenSlugs = new Set(mediaItems.map((i) => i.fieldData.slug).filter(Boolean));
  const claimed = new Set(mediaItems.map((i) => (matchEpisode(i.fieldData, episodes || []).episode || {}).id));
  let freeEpisodes = (episodes || []).filter((ep) => !claimed.has(ep.id));

  for (const info of uploads) {
    if (info.live_status || ignored.has(info.id)) continue;
    const existing = byVideoId.get(info.id);
    if (existing && !needsWork(existing, { transcripts: false })) continue;

    const youtube = buildFieldData(info, {
      transcriptHtml: '',
      speakers,
      series,
      sermonMinSeconds: SERMON_MIN_SECONDS,
      now,
    });
    if (youtube.thumbnail && (!existing || !(existing.fieldData.thumbnail || {}).url)) {
      youtube.thumbnail = await preferWebp(youtube.thumbnail);
    }

    if (existing) {
      const locked = sourceOf(existing.fieldData) === SOURCES.youtube ? new Set() : new Set(OWNED_FIELDS);
      const { patch, changed } = buildUpdatePatch(youtube, existing.fieldData, { speakers, locked });
      if (!changed) continue;
      log(`  ~ ${existing.fieldData.name}`);
      showChanges(diffFields(patch, existing.fieldData).filter((c) => c.field !== 'last-synced'));
      if (await write(existing, patch, existing.fieldData.name)) summary.filled++;
      continue;
    }

    // New video: Transistor's values when its episode is up, YouTube's otherwise.
    let desired = { ...youtube, [SOURCE_FIELD]: SOURCES.youtube };
    const match = matchEpisode(youtube, freeEpisodes);
    if (match.episode) {
      const { speaker, fields } = episodeFields(match.episode, speakers);
      if (speaker) {
        desired = { ...youtube, ...fields, [SOURCE_FIELD]: SOURCES.transistor };
        freeEpisodes = freeEpisodes.filter((ep) => ep !== match.episode);
      }
    }
    const fieldData = Object.fromEntries(
      Object.entries(desired).filter(
        ([, v]) => !(v === null || v === '' || (Array.isArray(v) && !v.length))
      )
    );
    fieldData.slug = uniqueSlug(slugify(desired.name), takenSlugs);
    takenSlugs.add(fieldData.slug);

    log(`  + ${desired.name} [${desired.type}] from ${desired[SOURCE_FIELD]}`);
    showChanges(diffFields(fieldData, {}).filter((c) => c.field !== 'last-synced'));
    if (dryRun) {
      summary.created++;
      continue;
    }
    try {
      const created = await webflow.createLiveItem(ids.media, fieldData);
      mediaItems.push(created && created.fieldData ? created : { id: created?.id, fieldData });
      summary.created++;
    } catch (error) {
      summary.failed++;
      log(`  ✗ ${desired.name}: ${error.message}`);
    }
  }

  // --- 2. Transistor -----------------------------------------------------
  log('\n[Transistor]');
  const matches = episodes ? matchAll(mediaItems, episodes) : new Map();
  for (const item of episodes ? mediaItems : []) {
    const plan = planUpgrade(item.fieldData, matches.get(item.id), speakers);
    if (plan.action === 'review') {
      summary.review++;
      log(`  ? ${item.fieldData.name} (${item.fieldData['youtube-video-id']}): ${plan.reason}`);
    }
    if (plan.action !== 'upgrade') continue;
    log(`  ~ ${item.fieldData.name} → "${plan.episode.title}" [${plan.basis}]`);
    showChanges(plan.changes);
    if (await write(item, plan.patch, item.fieldData.name)) {
      summary.upgraded++;
      Object.assign(item.fieldData, plan.patch);
    }
  }

  // --- 3. Podcast links --------------------------------------------------
  log('\n[Podcast]');
  // Only when a recent item still lacks its Apple link: video-only items never
  // get one, so "any item" would mean every run, and the lookup costs CPU.
  const recent = Date.now() - 60 * 86_400_000;
  const needsPodcast = mediaItems.some(
    (i) => !i.fieldData['apple-podcasts-episode-url'] && Date.parse(i.fieldData.date) > recent
  );
  // Apple sometimes refuses Cloudflare's shared IPs (HTTP 403). Skip the
  // podcast links for this run instead of failing the whole sync; items
  // missing links are retried on the next run.
  let apple = [];
  if (needsPodcast) {
    try {
      apple = await fetchApple(env.APPLE_PODCAST_ID);
    } catch (error) {
      log(`  ! Apple skipped: ${error.message}`);
    }
  }
  if (!needsPodcast) log('  every item from the last 60 days has its links');
  let spotify = [];
  if (needsPodcast && env.SPOTIFY_CLIENT_ID && env.SPOTIFY_CLIENT_SECRET) {
    try {
      spotify = await fetchSpotify({
        clientId: env.SPOTIFY_CLIENT_ID,
        clientSecret: env.SPOTIFY_CLIENT_SECRET,
        showId: env.SPOTIFY_SHOW_ID,
      });
    } catch (error) {
      log(`  ! Spotify skipped: ${error.message}`);
    }
  }
  const podcastItems = mediaItems.map((item) => ({
    id: item.id,
    title: item.fieldData.name || '',
    durationSeconds: item.fieldData['duration-seconds'] || null,
    date: item.fieldData.date || null,
    raw: item,
  }));
  const podcast = matchEpisodes(podcastItems, apple, { speakers });
  const spotifyByGuid = spotifyLinks(podcast.matches, spotify, speakers);
  for (const match of podcast.matches) {
    const { patch } = planPodcastPatch(match, { spotifyUrl: spotifyByGuid.get(match.ep.guid), speakers });
    if (!Object.keys(patch).length) continue;
    log(`  ~ ${match.item.title}`);
    showChanges(diffFields(patch, match.item.raw.fieldData));
    if (await write(match.item.raw, patch, match.item.title)) {
      summary.podcast++;
      Object.assign(match.item.raw.fieldData, patch);
    }
  }

  // --- 4. Speaker text ---------------------------------------------------
  log('\n[Speaker text]');
  for (const w of planReconcile(mediaItems, speakers).writes) {
    log(`  ~ ${w.title}: speaker-text ${JSON.stringify(w.from)} → ${JSON.stringify(w.to)}`);
    const item = mediaItems.find((i) => i.id === w.id);
    if (await write(item, { 'speaker-text': w.to }, w.title)) summary.speakers++;
  }

  // --- 5. Search markup --------------------------------------------------
  log('\n[Search markup]');
  const gaps = markupGaps(mediaItems);
  for (const g of gaps) log(`  ! ${g.name} (/media/${g.slug}) is missing ${g.missing.join(', ')}`);
  if (!gaps.length) log('  every live item has a thumbnail, YouTube ID, duration and date');
  summary.markup = gaps.length;

  const verb = dryRun ? 'would be ' : '';
  log(
    `\nDone: ${summary.created} ${verb}created, ${summary.filled} ${verb}filled from YouTube, ` +
      `${summary.upgraded} ${verb}upgraded to Transistor, ${summary.podcast} podcast, ` +
      `${summary.speakers} speaker-text, ${summary.review} for review, ${summary.markup} missing search markup, ${summary.failed} failed`
  );
  // Missing markup fields count as not-ok so the alert email goes out (once).
  return { ok: summary.failed === 0 && summary.markup === 0, dryRun, summary, lines };
}
