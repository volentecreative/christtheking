/**
 * The CTK channel's uploads from the YouTube Data API, shaped like yt-dlp's
 * `info` so lib/parse.js builds fields from either.
 *
 * Needs an OAuth access token for the channel (youtube.readonly). The API has
 * no bot check, unlike the player endpoint yt-dlp scrapes, so descriptions come
 * through from a cloud IP. Captions need a wider scope, so there are none here.
 *
 * Quota: one list call per 50 videos, twice. Under 10 units a run.
 */

const API = 'https://www.googleapis.com/youtube/v3';

async function get(path, params, token, fetchImpl) {
  const url = `${API}/${path}?${new URLSearchParams(params)}`;
  const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`YouTube ${path}: HTTP ${res.status} ${await res.text()}`);
  return res.json();
}

/** ISO 8601 duration (PT1H2M3S) → seconds. */
export function parseIsoDuration(text) {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(String(text || ''));
  if (!m) return 0;
  const [, d = 0, h = 0, min = 0, s = 0] = m.map((v) => Number(v || 0));
  return d * 86400 + h * 3600 + min * 60 + s;
}

/**
 * One videos.list resource → yt-dlp-shaped info. `live_status` mirrors yt-dlp's
 * values so the caller can skip live and upcoming streams the same way.
 */
export function toInfo(video) {
  const snippet = video.snippet || {};
  const live = video.liveStreamingDetails || {};
  const started = live.actualStartTime || snippet.publishedAt;
  const thumbnails = Object.values(snippet.thumbnails || {}).map((t) => ({
    url: t.url,
    width: t.width,
    height: t.height,
  }));
  return {
    id: video.id,
    title: snippet.title || '',
    description: snippet.description || '',
    duration: parseIsoDuration(video.contentDetails && video.contentDetails.duration),
    timestamp: started ? Math.floor(Date.parse(started) / 1000) : null,
    thumbnails,
    privacy: (video.status && video.status.privacyStatus) || null,
    live_status:
      snippet.liveBroadcastContent === 'live' ? 'is_live'
        : snippet.liveBroadcastContent === 'upcoming' ? 'is_upcoming'
          : null,
  };
}

/**
 * Every PUBLIC upload, newest first. Unlisted and private uploads are left out,
 * as yt-dlp's channel listing leaves them out (Sunday streams go out unlisted
 * and appear here once they're made public).
 *
 * `wanted(id)` limits the full fetch to the videos the caller will use: the id
 * listing is small, the full details are not, and the Worker counts CPU.
 */
export async function listUploads(token, channelId, { wanted = () => true, fetchImpl = fetch } = {}) {
  const channel = await get('channels', { part: 'contentDetails', id: channelId }, token, fetchImpl);
  const uploads = channel.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  if (!uploads) throw new Error(`YouTube: no uploads playlist for channel ${channelId}`);

  const ids = [];
  let pageToken = '';
  do {
    const page = await get(
      'playlistItems',
      { part: 'contentDetails', playlistId: uploads, maxResults: '50', ...(pageToken && { pageToken }) },
      token,
      fetchImpl
    );
    for (const item of page.items || []) ids.push(item.contentDetails.videoId);
    pageToken = page.nextPageToken || '';
  } while (pageToken);

  const videos = [];
  const fetchIds = ids.filter(wanted);
  for (let i = 0; i < fetchIds.length; i += 50) {
    const batch = await get(
      'videos',
      { part: 'snippet,contentDetails,status,liveStreamingDetails', id: fetchIds.slice(i, i + 50).join(',') },
      token,
      fetchImpl
    );
    videos.push(...(batch.items || []).map(toInfo));
  }
  return videos.filter((v) => v.privacy === 'public');
}
