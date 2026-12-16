import { test } from 'node:test';
import assert from 'node:assert/strict';

import { listUploads, parseIsoDuration, toInfo } from '../lib/youtube-api.js';

test('parseIsoDuration reads YouTube durations', () => {
  assert.equal(parseIsoDuration('PT57M10S'), 3430);
  assert.equal(parseIsoDuration('PT1H2M3S'), 3723);
  assert.equal(parseIsoDuration('PT45S'), 45);
  assert.equal(parseIsoDuration(''), 0);
});

test('toInfo shapes a video like yt-dlp and uses the stream start for live videos', () => {
  const info = toInfo({
    id: 'k4eJufnAmpY',
    snippet: {
      title: 'Sabbath',
      description: 'Sermon by Andy Naselli',
      publishedAt: '2026-12-14T07:45:18Z',
      liveBroadcastContent: 'none',
      thumbnails: { maxres: { url: 'https://i.ytimg.com/vi/k4eJufnAmpY/maxresdefault.jpg', width: 1280, height: 720 } },
    },
    contentDetails: { duration: 'PT57M10S' },
    status: { privacyStatus: 'public' },
    liveStreamingDetails: { actualStartTime: '2026-12-06T16:02:00Z' },
  });
  assert.equal(info.duration, 3430);
  assert.equal(info.timestamp, Date.parse('2026-12-06T16:02:00Z') / 1000);
  assert.equal(info.live_status, null);
  assert.equal(info.thumbnails[0].width, 1280);
});

test('listUploads pages through the uploads playlist and keeps public videos only', async () => {
  const fetchImpl = async (url) => {
    const u = new URL(url);
    const body = {
      '/youtube/v3/channels': { items: [{ contentDetails: { relatedPlaylists: { uploads: 'UU1' } } }] },
      '/youtube/v3/playlistItems': u.searchParams.get('pageToken')
        ? { items: [{ contentDetails: { videoId: 'b' } }] }
        : { items: [{ contentDetails: { videoId: 'a' } }], nextPageToken: 'p2' },
      '/youtube/v3/videos': {
        items: [
          { id: 'a', snippet: { title: 'A' }, contentDetails: { duration: 'PT1M' }, status: { privacyStatus: 'public' } },
          { id: 'b', snippet: { title: 'B' }, contentDetails: { duration: 'PT1M' }, status: { privacyStatus: 'unlisted' } },
        ],
      },
    }[u.pathname];
    return { ok: true, json: async () => body };
  };
  const videos = await listUploads('token', 'UC1', { fetchImpl });
  assert.deepEqual(videos.map((v) => v.id), ['a']);
});
