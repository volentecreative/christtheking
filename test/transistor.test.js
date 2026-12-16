import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildUpdatePatch } from '../lib/parse.js';
import {
  OWNED_FIELDS,
  describeChanges,
  fetchTransistorEpisodes,
  matchAll,
  matchEpisode,
  parseTransistorEpisodes,
  planUpgrade,
  sourceOf,
} from '../lib/transistor.js';

const SPEAKERS = [
  { id: 'sp-andy', name: 'Andy Naselli' },
  { id: 'sp-clint', name: 'Clint Manley' },
];

const ep = (over) => ({
  id: '1',
  title: 'Episode',
  author: 'Andy Naselli',
  publishedAt: '2026-12-06T16:00:00Z',
  durationSeconds: 3430,
  audioUrl: 'https://media.transistor.fm/a.mp3',
  videoUrl: null,
  ...over,
});

const SABBATH = ep({
  id: '3823311',
  title: 'Should Christians Treat Sunday as the Christian Sabbath?',
  videoUrl: 'https://www.youtube.com/watch?v=k4eJufnAmpY',
});

/* ---------------- matching ---------------- */

test('video_url containing the item video id wins, whatever the duration', () => {
  const m = matchEpisode({ 'youtube-video-id': 'k4eJufnAmpY', 'duration-seconds': 10 }, [ep({ id: 'x' }), SABBATH]);
  assert.equal(m.episode, SABBATH);
  assert.equal(m.basis, 'video');
});

test('duration within 5s matches when video_url is empty', () => {
  const target = ep({ id: 'b', durationSeconds: 2397 });
  const m = matchEpisode({ 'youtube-video-id': 'zzz', 'duration-seconds': 2398 }, [ep({ id: 'a', durationSeconds: 1200 }), target]);
  assert.equal(m.episode, target);
  assert.equal(m.basis, 'duration');
});

test('duration 6s off is no match, with a reason', () => {
  const m = matchEpisode({ 'duration-seconds': 2404 }, [ep({ durationSeconds: 2398 })]);
  assert.equal(m.episode, null);
  assert.match(m.reason, /no episode within 5s/);
});

test('an episode linked to a different video is never a duration match', () => {
  const m = matchEpisode(
    { 'youtube-video-id': 'mine', 'duration-seconds': 3430 },
    [ep({ videoUrl: 'https://www.youtube.com/watch?v=someoneElse' })]
  );
  assert.equal(m.episode, null);
});

test('several close durations: the closest date wins', () => {
  const near = ep({ id: 'near', publishedAt: '2026-11-29T16:00:00Z', durationSeconds: 3000 });
  const far = ep({ id: 'far', publishedAt: '2026-06-01T16:00:00Z', durationSeconds: 3001 });
  const m = matchEpisode({ 'duration-seconds': 3000, date: '2026-12-14T07:00:00Z' }, [far, near]);
  assert.equal(m.episode, near);
  assert.equal(m.basis, 'duration+date');
});

test('several close durations and a date tie is left for review', () => {
  const a = ep({ id: 'a', title: 'A', publishedAt: '2026-11-29T16:00:00Z', durationSeconds: 3000 });
  const b = ep({ id: 'b', title: 'B', publishedAt: '2026-12-13T16:00:00Z', durationSeconds: 3002 });
  const m = matchEpisode({ 'duration-seconds': 3000, date: '2026-12-06T16:00:00Z' }, [a, b]);
  assert.equal(m.episode, null);
  assert.match(m.reason, /2 episodes within 5s/);
});

test('matchAll: a video-linked claim beats a duration claim on the same episode', () => {
  const items = [
    { id: 'linked', fieldData: { name: 'Linked', 'youtube-video-id': 'k4eJufnAmpY', 'duration-seconds': 3430 } },
    { id: 'lookalike', fieldData: { name: 'Lookalike', 'youtube-video-id': 'other', 'duration-seconds': 3431 } },
  ];
  const freeSabbath = { ...SABBATH };
  const episodes = [freeSabbath, ep({ id: 'loose', durationSeconds: 3431 })];
  const results = matchAll(items, episodes);
  assert.equal(results.get('linked').episode, freeSabbath);
  assert.equal(results.get('lookalike').episode.id, 'loose');

});

test('matchAll: two duration claims on one episode — the closer date keeps it, a tie drops both', () => {
  const shared = ep({ id: 'shared', durationSeconds: 3000, publishedAt: '2026-12-06T16:00:00Z' });
  const near = { id: 'near', fieldData: { name: 'Near', 'duration-seconds': 3000, date: '2026-12-06T16:00:00Z' } };
  const far = { id: 'far', fieldData: { name: 'Far', 'duration-seconds': 3001, date: '2026-03-01T16:00:00Z' } };
  const r = matchAll([far, near], [shared]);
  assert.equal(r.get('near').episode, shared);
  assert.equal(r.get('far').episode, null);
  assert.match(r.get('far').reason, /also matches "Near"/);

  const twins = [
    { id: 'one', fieldData: { name: 'One', 'duration-seconds': 3000 } },
    { id: 'two', fieldData: { name: 'Two', 'duration-seconds': 3001 } },
  ];
  const tie = matchAll(twins, [shared]);
  assert.equal(tie.get('one').episode, null);
  assert.equal(tie.get('two').episode, null);
});

/* ---------------- metadata-source ---------------- */

const youtubeItem = {
  name: 'Should Christians Treat Sunday As The Christian Sabbath',
  date: '2026-12-14T07:45:18.000Z',
  'speaker-s': ['sp-clint'],
  'speaker-text': 'Clint Manley',
  'youtube-video-id': 'k4eJufnAmpY',
  'duration-seconds': 3431,
  'metadata-source': 'youtube',
};

test('a youtube item upgrades to Transistor values and is marked transistor', () => {
  const plan = planUpgrade(youtubeItem, { episode: SABBATH, basis: 'video' }, SPEAKERS);
  assert.equal(plan.action, 'upgrade');
  assert.deepEqual(plan.patch, {
    name: 'Should Christians Treat Sunday as the Christian Sabbath?',
    date: '2026-12-06T16:00:00Z',
    'speaker-s': ['sp-andy'],
    'speaker-text': 'Andy Naselli',
    'audio-url': 'https://media.transistor.fm/a.mp3',
    'metadata-source': 'transistor',
  });
  assert.deepEqual(
    describeChanges(plan.changes.filter((c) => c.field === 'date')),
    ['date: "2026-12-14T07:45:18.000Z" → "2026-12-06T16:00:00Z"']
  );
});

test('only fields that differ are patched (same instant in another format is equal)', () => {
  const nearlyDone = {
    ...youtubeItem,
    name: SABBATH.title,
    date: '2026-12-06T16:00:00.000Z',
    'speaker-s': ['sp-andy'],
    'speaker-text': 'Andy Naselli',
    'audio-url': SABBATH.audioUrl,
  };
  const plan = planUpgrade(nearlyDone, { episode: SABBATH, basis: 'video' }, SPEAKERS);
  assert.deepEqual(plan.patch, { 'metadata-source': 'transistor' });
});

test('a youtube item with no match is kept and listed for review', () => {
  const plan = planUpgrade(youtubeItem, { episode: null, reason: 'no episode within 5s of 3431s' }, SPEAKERS);
  assert.deepEqual(plan, { action: 'review', reason: 'no episode within 5s of 3431s' });
});

test('an author with no Contributor of that exact name is left for review', () => {
  const plan = planUpgrade(youtubeItem, { episode: ep({ author: 'Andrew Naselli' }), basis: 'video' }, SPEAKERS);
  assert.equal(plan.action, 'review');
  assert.match(plan.reason, /no Contributor named "Andrew Naselli"/);
});

test('transistor, manual and blank items are never overwritten', () => {
  for (const source of ['transistor', 'manual', '', undefined]) {
    const item = { ...youtubeItem, 'metadata-source': source };
    assert.deepEqual(planUpgrade(item, { episode: SABBATH, basis: 'video' }, SPEAKERS), { action: 'skip' });
  }
  assert.equal(sourceOf({}), 'manual');
  assert.equal(sourceOf({ 'metadata-source': '  ' }), 'manual');
});

test('YouTube cannot fill Transistor fields on a locked item, even blank ones', () => {
  const desired = { name: 'YouTube Title', date: '2026-12-14T00:00:00Z', 'speaker-s': ['sp-clint'], description: '<p>hi</p>' };
  const existing = { name: '', date: null, 'speaker-s': [], 'speaker-text': '', description: '' };
  const { patch } = buildUpdatePatch(desired, existing, { speakers: SPEAKERS, locked: new Set(OWNED_FIELDS) });
  assert.deepEqual(patch, { description: '<p>hi</p>' });

  const open = buildUpdatePatch(desired, existing, { speakers: SPEAKERS });
  assert.equal(open.patch.name, 'YouTube Title');
  assert.equal(open.patch['speaker-text'], 'Clint Manley');
});

/* ---------------- API parsing ---------------- */

test('parseTransistorEpisodes flattens JSON:API pages and drops unpublished episodes', () => {
  const episodes = parseTransistorEpisodes([
    {
      data: [
        { id: 7, attributes: { title: ' Marvel at Jesus ', author: 'Clint Manley', status: 'published', published_at: '2026-12-06T15:00:00Z', duration: 387, media_url: 'm', video_url: null } },
        { id: 8, attributes: { title: 'Next week', status: 'scheduled', duration: 100 } },
      ],
    },
  ]);
  assert.deepEqual(episodes, [
    { id: '7', title: 'Marvel at Jesus', author: 'Clint Manley', publishedAt: '2026-12-06T15:00:00Z', durationSeconds: 387, audioUrl: 'm', videoUrl: null },
  ]);
});

test('fetchTransistorEpisodes follows every page and sends the key', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, key: init.headers['x-api-key'] });
    const page = Number(/pagination\[page\]=(\d+)/.exec(url)[1]);
    return {
      ok: true,
      json: async () => ({ data: [{ id: page, attributes: { title: `E${page}`, duration: 1 } }], meta: { totalPages: 2 } }),
    };
  };
  const episodes = await fetchTransistorEpisodes('KEY', '85309', { fetchImpl });
  assert.deepEqual(episodes.map((e) => e.title), ['E1', 'E2']);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.key === 'KEY' && c.url.includes('show_id=85309')));
});
