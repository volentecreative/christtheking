# CTK — YouTube → Webflow sermon sync

Pulls uploads from [@ChristIsKingOfStillwater](https://www.youtube.com/@ChristIsKingOfStillwater)
and syncs them into the Christ the King Webflow **Media** collection.

No Google API key and no OAuth: `yt-dlp` handles listing, metadata, and captions.
(The `client_secret_*.json` sitting in this folder is left over from the first
attempt at this — nothing here reads it. Safe to delete.)

---

## Setup (one time)

**1. Requirements**

```bash
node --version      # needs 18+
yt-dlp --version    # brew install yt-dlp
```

No `npm install` — the script has zero dependencies.

**2. Webflow token**

Webflow → CTK site → **Settings → Apps & integrations → API access** → generate a
Site API token with **CMS read + write**. Then:

```bash
cp credentials.example.json credentials.json
# paste the token into credentials.json
```

`credentials.json` is gitignored. For CI, set `WEBFLOW_API_TOKEN` instead — env
vars always beat the file.

**Transistor key.** Transistor → Account → API → copy the key, then either add
`"transistorApiKey": "…"` to `credentials.json` or `export TRANSISTOR_API_KEY=…`.
Without it the YouTube sync still runs (new items take YouTube's values), but
`sync-transistor.js` won't.

**3. First run — look before you leap**

```bash
node sync-youtube.js --dry-run
```

This prints exactly what it would create and change, and writes nothing.

---

## Usage

```bash
node sync-youtube.js                  # sync everything new
node sync-youtube.js --dry-run        # preview only
node sync-youtube.js --limit 5        # only the 5 newest uploads
node sync-youtube.js --video lQXc-tgNQ5A
node sync-youtube.js --since 2026-01-01
node sync-youtube.js --no-transcripts # metadata only, much faster
node sync-youtube.js --draft          # create as drafts instead of publishing live
node sync-youtube.js --force          # refresh YouTube-owned fields on existing items
node sync-youtube.js --concurrency 2   # parallel YouTube fetches (default 3)
node sync-youtube.js --max-work 25    # fetch at most 25 videos this run
node sync-youtube.js --no-partial     # don't create items YouTube wouldn't describe
node sync-youtube.js --strict         # exit non-zero if any video is left unsynced
node sync-youtube.js --verbose
```

Exit codes: `0` clean · `1` a Webflow write failed · `2` config/setup problem.

A video YouTube refuses to describe is **not** a failed run — see
[When YouTube won't answer](#when-youtube-wont-answer).

---

## What it writes

`youtube-video-id` is the sync key — that's how a video is matched to an existing
item, so **don't edit that field in the Designer.**

| Webflow field | Source |
|---|---|
| `name` | video title |
| `slug` | slugified title, de-duplicated |
| `youtube-video-id` | video id — the sync key |
| `video-url` | `https://www.youtube.com/watch?v=…` |
| `thumbnail` | highest-resolution YouTube thumbnail, as WebP when YouTube serves it (see [Thumbnails as WebP](#thumbnails-as-webp)) |
| `date` | actual upload/premiere timestamp |
| `duration-seconds` | video length |
| `type` | `Sermon` ≥ 15 min, `Exhortation` below — **first sync only** |
| `description` | video description, as rich text |
| `transcript` | captions as `<p><a href="#t=…">m:ss</a> …</p>` |
| `scripture-raw` | first reference found in the title, else description |
| `speaker-s` | matched against the Speakers collection |
| `speaker-text` | **derived** — `speaker-s` rendered as `"A, B"`, reconciled every run |
| `series` | matched against existing Media Series |
| `last-synced` | timestamp of the run |

New items are **created live** (published immediately).

### When YouTube won't answer

YouTube bot-gates and throttles by IP, and a blocked per-video fetch used to mean
the video simply never reached the site. It no longer does.

The channel listing is a separate, much cheaper call that YouTube still answers
when it is refusing the per-video player endpoint, and it carries the title and
duration. So a video that is missing from Webflow is **created anyway**, from
that listing alone:

| Written without the full fetch | Left blank until a full fetch |
|---|---|
| `name`, `slug`, `youtube-video-id`, `video-url` | `description` |
| `duration-seconds`, `type` | `transcript` |
| `scripture-raw`, `speaker-s`, `series` | |
| `date` — from the channel's Atom feed | |
| `thumbnail` — from the image CDN | |

Only the description and the transcript genuinely need the blocked call. Two
other sources fill the rest, and neither touches the player endpoint YouTube
gates:

- **`date`** — `https://www.youtube.com/feeds/videos.xml?channel_id=…`, read by
  `lib/feed.js`. Plain XML on a different path, no key or session, carrying an
  **exact** `<published>` stamp: the same moment the full fetch would record. It
  covers only the ~15 newest uploads, which is the set a blocked run is usually
  working on; anything older keeps a blank date.
- **`thumbnail`** — `https://i.ytimg.com/vi_webp/<id>/<quality>.webp` (or `/vi/<id>/<quality>.jpg` when there's no WebP), read by
  `lib/thumbnail.js`. A plain image CDN with no bot gate. Qualities are *probed*
  best-first (`maxresdefault` → `sddefault` → `hqdefault`) rather than assumed,
  since which files exist depends on the source upload, so a probed URL is
  normally the exact file the full fetch would have picked.

Either source failing is a warning, not an error — the field stays blank and the
next run fills it.

Nothing is guessed. `date` and `name` are fill-only, so a value written here is
permanent — which is why the date must be the feed's exact stamp and never the
approximation yt-dlp derives from YouTube's relative "3 weeks ago" listing text.
That approximate timestamp is deliberately discarded in `lib/ytdlp.js`.

The item is logged as `PARTIAL` (or `PARTIAL — no date` when the feed had nothing
for it) and gets **no `last-synced`**, which is the whole mechanism: `needsWork()`
reads an item without it as never synced, so every later run re-fetches that
video until YouTube answers, and the blank fields then fill through the ordinary
fill-only path. No `--force` needed, and a title you fixed
in the Designer meanwhile is still safe.

### Filling in items that already exist

The same sources also top up an item that is **already in Webflow** when its
fetch fails — the case where the sync landed a video, you corrected the title,
date and speaker in the Designer, and the thumbnail was still blank.

This goes through the ordinary `buildUpdatePatch`, so it only ever writes into
**empty** fields. A title you rewrote, a date you took off the worship guide, a
speaker you assigned: none of it is touched. The patch also deliberately omits
`last-synced`, so the item stays eligible for the full fetch that will bring the
description and transcript.

`--no-partial` turns all of this off; `--strict` makes any unfetched video exit
non-zero. Neither `--video ID` (no listing data) nor `--since` (the cutoff is a
date, which is exactly what is missing here) takes the partial path at all.

This is what makes the GitHub Actions run useful despite the block: it lands the
videos, and a later run from a Mac fills in the rest.

### Transistor owns title, date, speaker and audio

Transistor show 85309 was built from the worship service guides, so its episode
title, `published_at` (the service Sunday), `author` and audio are correct.
YouTube's are not: upload dates trail the service by weeks, titles need
cleaning, and the speaker is a guess. So these Media fields come from Transistor:

| Media field | Transistor |
|---|---|
| `name` | `title`, exactly |
| `date` | `published_at` |
| `speaker-s` | the Contributor whose `name` equals `author` exactly |
| `speaker-text` | `author` |
| `audio-url` | `media_url` |

**`metadata-source`** on each item says who set them:

- `youtube` — the sync created it before its episode was up. Every run looks
  again, and once an episode matches, `sync-transistor.js` writes Transistor's
  values and sets `transistor`.
- `transistor` — set from Transistor. Never rewritten.
- `manual` — you set them. Never rewritten.
- *blank* — counts as `manual`, so everything fixed before this field existed
  stays put.

A new video whose episode is already up is created straight from Transistor
(slug included). Neither the YouTube nor the podcast sync writes these fields on
an item that isn't `youtube`, not even into a blank. To take an item back by
hand, set `metadata-source` to `manual`; to hand it back to the sync, `youtube`.

**Matching** an item to an episode (`lib/transistor.js`):

1. The episode's `video_url` contains the item's `youtube-video-id`.
2. Otherwise duration within 5 seconds (the audio usually runs ~1s short of the
   video), among episodes with no `video_url`. Several that close → the one
   dated the same or closest; a tie is not a match.
3. One episode never goes to two items: a `video_url` link wins, then the
   strictly closer date; otherwise neither gets it.

No confident match → the item keeps YouTube's values and is listed under
"check by hand" in the run log. So is a match whose `author` isn't a
Contributor yet: add the Contributor and the next run upgrades it.

```bash
node sync-transistor.js --dry-run            # every field it would change, item by item
node sync-transistor.js                      # write
node sync-transistor.js --dry-run --verbose  # also: transistor/manual items that differ from Transistor
```

### The rule that protects your work

On a re-run, an existing item only gets its **empty** fields filled in. Anything
with a value already — a title you fixed, a description you rewrote, a speaker
you assigned — is left alone.

Three fields have stricter rules:

- **`type`** is written only when the item is created, and never again — not even
  by `--force`. Reclassify an exhortation by hand and it stays reclassified.
- **`speaker-text`** is the exception to all of this: it is **derived**, not
  filled. Every run rewrites it from whatever `speaker-s` actually is — the id
  this run matched, or the one you assigned by hand, which wins because
  `speaker-s` is fill-only. It is written only when it has drifted, so a steady
  state produces no update. Never edit it by hand; edit `speaker-s`.

  It is reconciled by **`reconcile-speakers.js`** (`npm run speakers`), not by
  the YouTube sync. The derivation also runs inside both syncs, but they only
  reach it for items they decided to process, and `sync-youtube`'s gate is
  `needsWork()` — "does this item need a YouTube re-fetch?" — which every
  already-synced item answers no to. Backfilling a derived field has nothing to
  do with YouTube, so the reconcile pass walks every item instead. It hits no
  YouTube endpoint, which is also why it is the one sync step besides the
  podcast that is safe to automate on a cloud runner.

  It exists because Webflow cannot bind a multi-reference to a text element, and
  the media card is a component whose root is a **link** — so it can host
  neither the binding nor the nested Collection List a multi-reference needs.
  The card binds to this text field instead. The alternative, a hidden source
  list scraped by JS, cannot work at all: a Webflow Collection List caps at 100
  items and the Media collection holds more than that.

- **`speaker-s`** and **`series`** are filled when the Webflow field is *empty*,
  and never overwritten — not even by `--force`. This is what makes the workflow
  work: add a missing speaker to the Speakers collection, re-run, and the items
  that had no match get backfilled, while anything you assigned by hand is safe.

`--force` refreshes the YouTube-owned fields (title, description, thumbnail,
date, duration, transcript) only.

**Note:** the log line for an updated item shows the name as it exists in
Webflow, not the YouTube title. If you renamed something in the Designer, the
sync keeps your name — run with `--verbose` to see the YouTube title alongside it.

### Title normalization

YouTube titles arrive in four or five different house styles. `normalizeTitle()`
in `lib/parse.js` reduces them to one, and `buildFieldData` runs every new item
through it:

| Off the title | Why |
| --- | --- |
| `Andy Naselli - ` prefix | the speaker is its own CMS field, shown under the title |
| `\| 1 Timothy - Part 19` suffix | the series is its own field, shown in the meta line and the breadcrumb |
| `Exhortation - ` / `Sermon - ` label | that's the Type field |
| a trailing `(1 Timothy 3:1)` | that's Scripture Raw, shown on the item page |
| a trailing period | titles aren't sentences |

Everything left is title-cased, with articles, coordinating conjunctions and
prepositions of three letters or fewer lowercased mid-title. Words the author
already shaped are left alone: ALL-CAPS (`LORD`, `ESV`), internal capitals
(`McCheyne`), and anything containing a digit.

Two deliberate refusals:

- **A reference only comes off the end, and only with a digit after the book
  name.** "God Loved the World: 11 Questions About John 3:16" keeps its
  reference — stripping it would leave "11 Questions About" dangling — and
  "(John Piper)" is a name, not the gospel of John.
- **A part marker inside the reference parentheses survives.**
  `What Must Deacons Be? (1 Timothy 3:8-13, Part 2 of 2)` becomes
  `What Must Deacons Be? (Part 2 of 2)`, because part 1 and part 2 are otherwise
  indistinguishable in a list.

`scripture-raw` is parsed from the **raw** title, before normalization, so the
reference is captured on its way out.

`name` is fill-only (see above), so this only shapes items on first sync — it
never rewrites a title you or the worship guides have already corrected.

### Sermon vs. Exhortation

The 900-second cutoff was calibrated against the 25 items already in the
collection: exhortations run 157–338s, sermons 1417–3458s. The gap is wide, so
the split is unambiguous — but it's still a guess about length, not content.
Change `sermonMinSeconds` in `credentials.json` if that ever drifts, and fix
individual mistakes in the Designer — the sync won't overwrite you.

### The breadcrumb's filter links

Both filter crumbs on a media item — the Type and the Series — link back to the
media listing filtered to themselves, and neither needs a CMS field to do it.

Each crumb's label is bound to a CMS field (Media > Type, Media > Series > Name)
and carries `data-crumb-filter="type"` / `data-crumb-filter="series"`. A small
embed sitting just after the breadcrumb builds each href from the label it finds:

```js
document.querySelectorAll('[data-crumb-filter]').forEach(function (crumb) {
  var field = crumb.getAttribute('data-crumb-filter');
  var value = (crumb.textContent || '').trim();
  crumb.href = value ? '/media?' + field + '_equal=' + encodeURIComponent(value) : '/media';
});
```

So adding a Type option or a Media Series is the whole job — the crumb links
correctly with no per-item filter URL and no conditional visibility. Each link's
static href is `/media`, so a failure to run lands on the unfiltered listing
rather than the wrong filter.

Three things make this the shape it is:

- **Webflow can't concatenate a query string**, and Type is an Option field,
  which can't be bound to a link at all. This is the one job on the page the
  style panel genuinely cannot do.
- **The values are the human-readable ones** — `Congregational Worship`, not
  `congregational-worship` — because that's what the listing's filter matches
  on, and it means the filter chip reads properly. `encodeURIComponent` covers
  the spaces; a Webflow **Link** field could not, which is what the old
  slug-based `Filter URL` field was working around. That field is gone.
- **Finsweet applies `?<field>_equal=` even when the filter dropdown has no
  checkbox for that value** (verified against the live listing), so a new Type
  links correctly the moment you add it. You'd still add a checkbox for people
  browsing rather than arriving by breadcrumb.

---

## Thumbnails as WebP

Media cards download each item's `thumbnail` as-is: Webflow re-hosts an Image
field's URL byte for byte, and Collection List images get no `srcset`, so a
phone fetches the full 1280×720 file for a ~360px card. YouTube serves the same
frame as WebP from `/vi_webp/` at roughly 40% of the JPEG's bytes, so the sync
writes that instead (`preferWebp` / `resolveThumbnailUrl` in `lib/thumbnail.js`,
falling back to the JPEG whenever a WebP isn't there).

`refresh-thumbnails.js` brings existing items across: every Media item with a
`youtube-video-id` whose current thumbnail isn't already a `.webp` gets
YouTube's WebP. It's idempotent and runs in the daily Action after the podcast
step; locally:

```bash
node refresh-thumbnails.js --dry-run
node refresh-thumbnails.js
```

It overwrites the thumbnail field, so a thumbnail replaced by hand with a
non-YouTube image would be swapped back — use `--video <id>` to limit a run.

## Transcripts

Captions come from `yt-dlp`, preferring a human-uploaded English track and
falling back to YouTube's auto-generated one. Rolling auto-caption duplication
is collapsed, inline markup and `[Music]` tags are stripped, and the text is
chunked into timestamped paragraphs matching the format already in the CMS.

Fresh uploads often have no captions for the first 10–60 minutes. That's not an
error — the video syncs without a transcript, and the **next run backfills it**
(an empty transcript is an empty field, so it gets filled).

`--no-transcripts` skips captions entirely if you just want metadata (though it
saves no time — see below).

### What a run decides to fetch

`last-synced` is the guard. Once the script has synced an item, whatever
YouTube had was written, and an empty field means YouTube has nothing — so the
item is done. **Empty is not the same as incomplete.**

This matters more than it sounds: 90 of CTK's 92 videos have no YouTube
description, and most have no series. An earlier version treated any empty
field as "needs work", so every item stayed eligible forever and two separate
`--max-work` runs were spent re-fetching videos that were already finished.

The one exception is a missing transcript — captions can appear an hour or two
after upload, so those are retried on later runs, for up to 14 days. After that
the sync accepts that the video has no captions and stops asking.

To re-run speaker/series matching after adding to those collections, use
`--force` (it re-fetches, but never overwrites a value you set by hand).

---

## Everything at once (`sync-all.js`)

One command, run from a machine YouTube will talk to — a Mac on a residential
IP, not a cloud runner. That is the whole reason it exists: on GitHub Actions
the first two steps are degraded by the bot check, and here they are not.

```bash
npm run all -- --captions ~/ctk-captions --dry-run   # preview everything
npm run all -- --captions ~/ctk-captions             # do it
npm run all                                          # no local captions
```

It runs the three scripts in order and prints a combined verdict:

| | |
|---|---|
| 1. `sync-youtube.js` | everything YouTube will hand over |
| 2. `import-transcripts.js` | local `.vtt` files for the transcripts it wouldn't |
| 3. `sync-podcast.js` | audio and platform links from the podcast feeds |

**The order is the point.** `import-transcripts` marks an item synced — correct
on its own, since it stops `sync-youtube` re-fetching a video it cannot fetch —
but it also means `sync-youtube` will then skip that item entirely. Import first
and you get transcripts and permanently lose descriptions. Sync first and it
takes everything YouTube offers, transcripts included; the import becomes a
mop-up for whatever failed. Same files, same commands, strictly more data.

`--dry-run`, `--verbose` and `--force` pass through to every step.
`--skip-podcast` drops step 3. Anything after `--` goes to `sync-youtube.js`
alone:

```bash
node sync-all.js --captions ~/caps -- --max-work 25 --concurrency 2
```

Exit codes: `0` every step clean · `1` a step reported a real failure · `2` a
step hit a config or setup problem, in which case the later steps are **skipped**
rather than made to hit the same wall three times.

---

## Transcripts from local .vtt files (`import-transcripts.js`)

Transcripts are the one field a GitHub runner can never supply: captions come
from the player endpoint YouTube bot-gates, and no amount of cleverness gets
around it. So they have to come from a machine YouTube will talk to.

If you already have the `.vtt` files — because you ran yt-dlp on your Mac — this
pushes them straight into the Media collection. It never contacts YouTube at
all, so it can't be throttled or gated, and it finishes in seconds.

```bash
# 1. On a machine YouTube talks to, pull the captions:
yt-dlp --skip-download --write-subs --write-auto-subs --sub-langs 'en.*,en' \
       --convert-subs vtt -o '%(title)s [%(id)s].%(ext)s' \
       https://www.youtube.com/@ChristIsKingOfStillwater/videos

# 2. Preview, then import:
node import-transcripts.js --dir ~/ctk-captions --dry-run
node import-transcripts.js --dir ~/ctk-captions
```

`--force` replaces transcripts that are already there · `--strict` makes
unmatched files exit non-zero · `--verbose` shows skips and which file won.

Exit codes: `0` clean · `1` a Webflow write failed · `2` config/setup problem.

### How files are matched

**On video id, never on title.** Titles drift between YouTube and the CMS — that
is the whole point of `normalizeTitle` — and a transcript on the wrong sermon is
worse than no transcript.

The id is read out of the filename and then checked against the ids already in
Webflow, so any `-o` template works: `[dQw4w9WgXcQ]` in brackets, or a bare
`dQw4w9WgXcQ.en.vtt`. That cross-check is what makes a bare scan safe —
`Forgiveness.en.vtt` is eleven legal id characters, but "Forgiveness" is not one
of the channel's videos, so it matches nothing instead of something wrong. A
filename naming *two* known videos is reported and skipped, never guessed at.

Where a video has several tracks, a human-written one beats yt-dlp's
auto-generated `.a.en` and untranslated `-orig` — the same preference the main
sync uses, now shared between them.

### What it deliberately won't do

- **Overwrite an existing transcript** without `--force`. Same rule as the rest
  of the pipeline: what's already in the CMS wins.
- **Write an empty transcript.** A `.vtt` with a header and no cues is reported
  and skipped, because writing it would mark the item done and hide the gap.

Imported items *are* marked synced, so `sync-youtube.js` stops re-fetching them
and stops burning its `--max-work` budget on videos it can't fetch anyway.
Descriptions aren't touched; `npm run sync -- --force` from that same machine
still refreshes those.

---

## Ignoring a video

Deleting an item in the Designer does **not** keep it gone. The video is still
on the channel, so the next run sees it as missing and recreates it.

`ignored-videos.json` in this folder is what makes a deletion stick:

```json
{
  "ignore": [
    { "id": "bezHcAlVmtw", "why": "duplicate re-upload" }
  ]
}
```

Delete the item in Webflow, add its video id here, done. Removing an id brings
the video back on the next run, so this is reversible.

Currently ignored: three duplicate re-uploads (the same sermon posted twice on
the channel). In each case the copy owning the clean, un-suffixed slug was kept.

---

## Speed, and YouTube throttling

**YouTube throttles this, and the throttling gets worse the longer you run.**
This is the single most important thing to know about the script.

From the first full backlog run (146 videos, concurrency 5, Aug 2026):

| Videos | Time per video |
|---|---|
| 1–37 | ~44s |
| 38–47 | ~101–124s |
| 58–62 | ~147s |
| 63–67 | ~230s |
| 68–146 | **timeout** — 79 consecutive failures |

The run took 5 hours and completed 42 creates + 24 updates before YouTube
choked it off entirely. Shorter runs don't hit this: a 20-minute pass over the
same channel finished fine. It's sustained volume that triggers the ramp.

Related measurements, for reference:

| Setup | Per video | Throughput |
|---|---|---|
| 1 at a time | ~12s | 0.083 videos/sec |
| 5 at a time | ~43s | 0.116 videos/sec |

Concurrency 5 buys only ~1.4× over serial, and it provokes the throttle faster.
**The default is now 3.**

### Backfilling a large backlog

Do it in chunks across sessions rather than one long run:

```bash
export YTDLP_COOKIES_FROM_BROWSER=chrome   # authenticated = throttled much less
node sync-youtube.js --max-work 25 --concurrency 2
```

Repeat over a few sittings. The sync is idempotent — each run picks up exactly
what's missing and skips everything already complete, so chunking costs nothing
but wall-clock patience.

Built-in protections:

- **Circuit breaker.** After 5 consecutive failures the fetch phase stops
  instead of grinding for hours. Everything already fetched still gets written.
- **`--max-work N`** caps how many videos a single run will fetch.
- **`--sleep-requests`** (default 1s, via `YTDLP_SLEEP_REQUESTS`) paces the HTTP
  requests yt-dlp makes.
- **Timeouts are reported compactly** — you get a count and the first ten URLs,
  not 79 copies of the full command line.

If you see mass timeouts: wait a few hours, then resume. Nothing is lost.

### Things that are NOT the cost

Verified, so nobody re-litigates them:

- **Captions are free.** A metadata-only pass takes the same time as one with
  transcripts. `--no-transcripts` saves nothing.
- **It isn't CPU.** A bare yt-dlp call uses ~1s of CPU across 20s of wall clock.
- Collapsing two yt-dlp calls into one, `--no-simulate`, `youtube:skip=dash,hls`
  — all kept where sensible, all worth ~0, because the cost is server-side.

Steady state is fine: once the backlog is in, a weekly run touches a handful of
videos and finishes in well under a minute.

---

## Running it on a schedule (Cloudflare Worker)

The schedule runs on Cloudflare, in the Worker **`ctk-media-sync`** on the
**Christ the King Church** Cloudflare account (`media-worker/`). It moved off
GitHub Actions because scheduled Actions started up to 22 hours late and
skipped days (including a Sunday).

**When:** hourly on Sundays and Mondays (UTC), daily at 15:00 UTC otherwise.

**What one run does** (`media-worker/src/sync.js`, built from the same `lib/` code as the scripts):

1. **YouTube:** new public uploads become Media items, created from
   Transistor when the episode is already up. Items that were never synced get
   their blanks filled. This uses the YouTube Data API, signed in through the
   livestream Worker (`ctk-live`): it reads the access token `ctk-live` keeps
   in its KV and asks `ctk-live` for a status check if the token has lapsed. No
   bot check, so descriptions come through. No transcripts: those come from
   Whisper locally (`import-transcripts.js`).
2. **Transistor:** `youtube` items are upgraded once an episode matches.
3. **Podcast:** Apple and Spotify links, looked up only while a Media item
   from the last 60 days is still missing its Apple link.
4. **Speaker text:** follows `speaker-s`.

If Transistor or YouTube is down, the other steps still run and the run counts
as failed.

**Run it by hand** (the key is in `~/.config-ctk/sync-run-key`):

```bash
K=$(cat ~/.config-ctk/sync-run-key)
curl "https://sync.christtheking.build/run?dry=1&key=$K"   # preview: every field it would change
curl "https://sync.christtheking.build/run?key=$K"         # write
curl "https://sync.christtheking.build/last?key=$K"        # log of the last scheduled run
curl  https://sync.christtheking.build/                    # health: last run, ok or not
```

**Alerts:** the `ALERT_EMAILS` secret (Volente) gets an email when runs start failing,
when they recover, and when 36 hours pass with no good run. That last one
catches a run Cloudflare cuts off, which can't report itself.

**Plan / CPU:** the account is on the free Workers plan, nominally 10 ms of CPU
per run. A run measures 30–50 ms, almost all of it parsing the 4.6 MB Media
list (every transcript comes with it). Cloudflare currently lets these finish.
If it ever stops, the 36-hour alert fires; Workers Paid ($5/month) lifts the
limit to 30 s.

**Deploy** (wrangler signed in to the CTK account; see `~/.config-ctk`):

```bash
cd media-worker
npx wrangler deploy
npx wrangler secret put TRANSISTOR_API_KEY   # also WEBFLOW_API_TOKEN, SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, RUN_KEY, ALERT_EMAILS
npx wrangler tail                            # watch a run
```

`.github/workflows/sync.yml` is still there, manual-only (Actions → Sync →
Run workflow). It's a backup that runs the scripts, yt-dlp included, if the
Worker is ever down.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| `yt-dlp not found` | `brew install yt-dlp`, or set `YTDLP_PATH` |
| `Webflow 401` | Token is wrong or expired — regenerate it |
| `Webflow 403` | Token lacks CMS write scope |
| `Webflow 409` | Slug collision; the script de-dupes, so this means an item was added by hand mid-run |
| "Sign in to confirm you're not a bot" | `yt-dlp -U`, then set `YTDLP_COOKIES_FROM_BROWSER=chrome` |
| Duplicate items appear | Something cleared `youtube-video-id` on an item — restore it and re-run |

Sanity check any time: `node sync-youtube.js --dry-run --limit 3`

---

## Front-end code (`webflow/`)

The site's custom code lives in [`webflow/`](webflow/), version-controlled
rather than only in the Designer. The shared behaviour — modals, the FAQ
accordion, header measurement, the mobile menu, smooth anchor scrolling — comes
from [narthex](https://github.com/volentecreative/narthex), Volente's
attribute-driven library for Webflow. See [`webflow/README.md`](webflow/README.md)
for what moved, what stayed, and the Designer-side attributes that go with it.

This is unrelated to the sync scripts above; they share a repo, not a runtime.

---

## Tests

```bash
npm test
```

The 38 offline tests cover caption parsing, transcript formatting, scripture
extraction, speaker/series matching, the Sermon/Exhortation threshold (asserted
against all 25 real durations), the concurrency helper (ordering, limit,
failure isolation), the yt-dlp wrapper against a stub binary, and — most
importantly — the update rules that keep re-runs from clobbering manual edits.

They need no network, so they also run fine in CI.

---

## Podcast sync (`sync-podcast.js`)

Fills the audio and platform-link fields on Media items from the CTK podcast,
**and backfills the speaker** — the podcast titles name the preacher where the
YouTube titles don't.

```bash
node sync-podcast.js --dry-run --report podcast-report.csv   # match, write nothing
node sync-podcast.js                                          # write
```

| Field | Source |
|---|---|
| `distributor-episode-id` | Apple `episodeGuid` — permanent key for future runs |
| `apple-podcasts-episode-url` | Apple per-episode deep link |
| `audio-url` | the episode's audio file (Subsplash CDN) |
| `spotify-episode-url` | Spotify per-episode link (needs credentials) |
| `speaker-s` | parsed from the podcast title, or failing that the description ("Sermon by X on …"), **only when the field is blank** |
| `date` | the service date from the description ("recorded on October 25, 2026"): fills a blank date, and corrects one that is **later** than the recording — a YouTube batch-upload stamp. A date on or before the service day, or on the hand-set convention (exactly 15:00/16:00Z), was set by hand and is never touched. Exhortations get 15:00Z, sermons 16:00Z, matching the hand-set dates. |

### Why it matches on duration

The podcast audio and the YouTube video differ by **exactly 1 second** on every
sampled pair (YouTube rounds up), which makes duration close to a unique
fingerprint. The other signals are unreliable:

- **Titles disagree.** YouTube: `Sing: Part 2 of 3 | Congregational Worship - Part 6`.
  Podcast: `Andy Naselli - Sing: Part 2 of 3—Why Should a Church Continually Sing the Psalms?`
- **Dates drift.** The podcast snaps to Sunday 10:00 UTC; YouTube uses the real
  upload time. *Pray and Give* is Jul 5 on the podcast, Jul 7 on YouTube.

- **Some dates are badly wrong.** CTK bulk-uploaded its back catalogue to
  YouTube on 2025-04-23, so 26 videos all carry that upload date while the
  podcast has the real preaching dates — years apart. A duration match with a
  strong title is therefore accepted *without* any date agreement.

So duration decides, date and title corroborate, and matching is strictly
one-to-one. Anything the rules can't settle is listed as ambiguous in the report
rather than guessed — a wrong audio file on a sermon is worse than a blank field.

### Sources

- **Apple** — keyless. One `itunes.apple.com/lookup` call returns all 143
  episodes with guid, deep link, audio url, title and duration. This is the
  whole archive, so the Subsplash RSS (which only serves ~61 recent episodes)
  isn't used.
- **Spotify** — needs a free developer app (developer.spotify.com → Create app),
  then put the client id/secret in `credentials.json` under `podcast`. Spotify
  doesn't expose the RSS guid, so its episodes are joined on the same duration
  fingerprint. Without credentials the sync still runs and leaves Spotify blank.

### Speakers

Sermons are titled `Nathan Colestock - …` on the podcast; exhortations are
titled `Exhortation - …` with no name, so those stay unattributed.

First-name variants are handled: the podcast says `Clinton Manley` where the CMS
says `Clint Manley`, and `Thomas Dodds` vs `Tom Dodds`. A surname must match
exactly and the first names must agree by prefix or known nickname, so
`James Piper` never resolves to `John Piper`. A speaker is
only written when the Webflow field is empty, and only when a matching Speaker
record exists — an unknown name is reported, never invented.
