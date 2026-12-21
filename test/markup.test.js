import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markupGaps } from '../lib/markup.js';

const now = Date.parse('2026-12-21T12:00:00Z');
const old = '2026-12-01T00:00:00Z';
const full = {
  name: 'A',
  slug: 'a',
  thumbnail: { url: 'https://x/y.webp' },
  'youtube-video-id': 'zvheD8EPiXs',
  'duration-seconds': 2677,
  date: '2026-02-15T16:00:00Z',
};

test('complete items pass', () => {
  assert.deepEqual(markupGaps([{ createdOn: old, fieldData: full }], now), []);
});

test('missing fields are named', () => {
  const f = { ...full, thumbnail: null, 'duration-seconds': 0, 'youtube-video-id': '' };
  assert.deepEqual(markupGaps([{ createdOn: old, fieldData: f }], now), [
    { name: 'A', slug: 'a', missing: ['thumbnail', 'youtube-video-id', 'duration-seconds'] },
  ]);
});

test('drafts, archived and brand-new items are skipped', () => {
  const f = { ...full, thumbnail: null };
  const items = [
    { isDraft: true, createdOn: old, fieldData: f },
    { isArchived: true, createdOn: old, fieldData: f },
    { createdOn: '2026-12-21T06:00:00Z', fieldData: f },
  ];
  assert.deepEqual(markupGaps(items, now), []);
});
