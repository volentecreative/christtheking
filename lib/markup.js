/**
 * Fields the sermon page's video markup (Media Template head JSON-LD) needs.
 * A published item missing one gives Google a critical "Videos" error, which
 * can keep the sermon out of video results. Items get a grace period, since a
 * new upload's blanks are usually filled by the next run.
 */
export const MARKUP_FIELDS = {
  thumbnail: (f) => Boolean(f.thumbnail && f.thumbnail.url),
  'youtube-video-id': (f) => /^[\w-]{11}$/.test(f['youtube-video-id'] || ''),
  'duration-seconds': (f) => Number(f['duration-seconds']) > 0,
  date: (f) => !Number.isNaN(Date.parse(f.date || '')),
};

const GRACE_MS = 12 * 3_600_000;

/** [{ name, slug, missing: [field, …] }] for live items old enough to judge. */
export function markupGaps(items, now = Date.now()) {
  return items
    .filter((i) => !i.isDraft && !i.isArchived)
    .filter((i) => !i.createdOn || now - Date.parse(i.createdOn) > GRACE_MS)
    .map((i) => ({
      name: i.fieldData.name,
      slug: i.fieldData.slug,
      missing: Object.keys(MARKUP_FIELDS).filter((k) => !MARKUP_FIELDS[k](i.fieldData)),
    }))
    .filter((g) => g.missing.length);
}
