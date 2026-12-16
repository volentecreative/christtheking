#!/usr/bin/env node
/**
 * Christ the King — Transistor → Webflow metadata.
 *
 * Transistor show 85309 is the source of truth for each Media item's title,
 * date, speaker and audio. This upgrades every item whose `metadata-source` is
 * "youtube" (created from YouTube before its episode existed) once an episode
 * matches, and marks it "transistor". Items marked "transistor" or "manual",
 * or with no value at all, are never written.
 *
 * Matching: the episode's video_url contains the item's YouTube id; otherwise
 * duration within 5s, the same or closest date breaking ties. Anything not
 * confident is listed for review and keeps its YouTube values. See
 * lib/transistor.js.
 *
 * It calls no YouTube endpoint, so it runs fine on a cloud runner.
 *
 * Usage:
 *   node sync-transistor.js --dry-run   # list every field it would change, write nothing
 *   node sync-transistor.js             # write
 *   node sync-transistor.js --verbose   # also list transistor/manual items whose title, speaker or day differ
 *
 * Needs TRANSISTOR_API_KEY (Transistor → Account → API) and WEBFLOW_API_TOKEN,
 * or `transistorApiKey` / `webflowToken` in credentials.json.
 *
 * Exit codes: 0 = clean, 1 = a Webflow write failed, 2 = config problem.
 */

import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  describeChanges,
  diffFields,
  episodeFields,
  fetchTransistorEpisodes,
  matchAll,
  planUpgrade,
  sourceOf,
} from './lib/transistor.js';
import { WebflowClient } from './lib/webflow.js';

const HERE = dirname(fileURLToPath(import.meta.url));

const DEFAULTS = {
  transistorShowId: '85309',
  mediaCollectionId: '6a5701458bc1d1a8814d8a51',
  speakersCollectionId: '6a5fa8a8b477fb672729b2e1',
};

const log = {
  info: (m) => console.log(m),
  step: (m) => console.log(`  ${m}`),
  error: (m) => console.error(`  ✗ ${m}`),
};

function fail(message) {
  console.error(`\nFATAL: ${message}\n`);
  process.exit(2);
}

export function loadTransistorConfig() {
  let file = {};
  const path = process.env.CTK_CREDENTIALS || join(HERE, 'credentials.json');
  if (existsSync(path)) {
    try {
      file = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      fail(`Could not parse ${path}: ${error.message}`);
    }
  }
  const collections = file.collections || {};
  return {
    webflowToken: process.env.WEBFLOW_API_TOKEN || process.env.WEBFLOW_TOKEN || file.webflowToken,
    apiKey: process.env.TRANSISTOR_API_KEY || file.transistorApiKey || null,
    showId: process.env.CTK_TRANSISTOR_SHOW_ID || file.transistorShowId || DEFAULTS.transistorShowId,
    mediaCollectionId: collections.media || DEFAULTS.mediaCollectionId,
    speakersCollectionId: collections.speakers || DEFAULTS.speakersCollectionId,
  };
}

function parseArgs(argv) {
  const options = { dryRun: false, verbose: false };
  for (const arg of argv) {
    switch (arg) {
      case '--dry-run': case '-n': options.dryRun = true; break;
      case '--verbose': case '-v': options.verbose = true; break;
      case '--help': case '-h': options.help = true; break;
      default: fail(`Unknown flag: ${arg}\nRun with --help for usage.`);
    }
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0]);
    return 0;
  }

  const config = loadTransistorConfig();
  if (!config.webflowToken) fail('No Webflow API token. See the README.');
  if (!config.apiKey) fail('No Transistor API key. Set TRANSISTOR_API_KEY (Transistor → Account → API).');

  log.info(`\nCTK Transistor sync — ${new Date().toLocaleString()}`);
  if (options.dryRun) log.info('DRY RUN — nothing will be written to Webflow.\n');

  const webflow = new WebflowClient(config.webflowToken);
  let episodes, mediaItems, speakerItems;
  try {
    [episodes, mediaItems, speakerItems] = await Promise.all([
      fetchTransistorEpisodes(config.apiKey, config.showId),
      webflow.listAllItems(config.mediaCollectionId),
      webflow.listAllItems(config.speakersCollectionId),
    ]);
  } catch (error) {
    fail(error.message);
  }
  const speakers = speakerItems.map((s) => ({ id: s.id, name: s.fieldData.name }));

  const counts = {};
  for (const item of mediaItems) counts[sourceOf(item.fieldData)] = (counts[sourceOf(item.fieldData)] || 0) + 1;
  log.step(`Transistor: ${episodes.length} published episodes`);
  log.step(
    `Webflow: ${mediaItems.length} media items — ` +
      Object.entries(counts).map(([source, n]) => `${n} ${source}`).join(', ')
  );

  const matches = matchAll(mediaItems, episodes);
  const summary = { upgraded: 0, review: [], failed: 0, drift: [] };
  log.info('');

  for (const item of mediaItems) {
    const data = item.fieldData;
    const match = matches.get(item.id);
    const plan = planUpgrade(data, match, speakers);

    if (plan.action === 'skip') {
      // Not ours to write. Worth knowing when it disagrees with Transistor, though.
      if (match.episode) {
        // Title, speaker and service day only: hand-set times and old audio
        // hosts differ by design and would bury anything that matters.
        const drift = diffFields(episodeFields(match.episode, speakers).fields, data).filter(
          (c) =>
            ['name', 'speaker-s'].includes(c.field) ||
            (c.field === 'date' && String(c.from).slice(0, 10) !== String(c.to).slice(0, 10))
        );
        if (drift.length) summary.drift.push({ item, drift });
      }
      continue;
    }

    if (plan.action === 'review') {
      summary.review.push({ item, reason: plan.reason });
      continue;
    }

    const label = data.name || item.id;
    log.step(`~ ${label}  [${plan.basis} → "${plan.episode.title}"]`);
    for (const line of describeChanges(plan.changes)) log.step(`    ${line}`);

    if (!options.dryRun) {
      try {
        if (item.isDraft) await webflow.updateDraftItem(config.mediaCollectionId, item.id, plan.patch);
        else await webflow.updateLiveItem(config.mediaCollectionId, item.id, plan.patch);
      } catch (error) {
        summary.failed++;
        log.error(`${label}: ${error.message}`);
        continue;
      }
    }
    summary.upgraded++;
  }

  if (summary.review.length) {
    log.info(`\n${summary.review.length} YouTube item(s) with no confident Transistor match — kept as YouTube, check by hand:`);
    for (const { item, reason } of summary.review) log.step(`? ${item.fieldData.name} (${item.fieldData['youtube-video-id'] || 'no video id'}) — ${reason}`);
  }

  if (summary.drift.length) {
    log.info(`\n${summary.drift.length} transistor/manual item(s) differ from Transistor on title, speaker or day (left alone).`);
    if (options.verbose) {
      for (const { item, drift } of summary.drift) {
        log.step(`${item.fieldData.name} [${sourceOf(item.fieldData)}] (item → Transistor)`);
        for (const line of describeChanges(drift)) log.step(`    ${line}`);
      }
    }
  }

  log.info(
    `\nDone — ${summary.upgraded} item(s) ${options.dryRun ? 'would be ' : ''}upgraded to Transistor, ` +
      `${summary.review.length} for review, ${summary.failed} failed` +
      `${options.dryRun ? ' (dry run)' : ''}\n`
  );
  return summary.failed ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().then((code) => process.exit(code)).catch((error) => {
    console.error(`\nFATAL: ${error.stack || error.message}\n`);
    process.exit(2);
  });
}

export { main };
