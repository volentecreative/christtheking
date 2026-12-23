# Site search index

Search on christtheking.build runs in the visitor's browser, over files this
folder builds. No Worker, no search service, no keys.

| File | What it is |
| --- | --- |
| `build.js` | Reads the sitemap and the public pages, writes the index |
| `publish.sh` | Runs it and commits the result to the `search-index` branch |
| `../.github/workflows/search-index.yml` | Runs that on a schedule, by hand, or on a `repository_dispatch` of type `site-published` |
| `../webflow/registered/site-search.js` | The client. Its first half (words, Scripture references, reading a page, ranking) is also what `build.js` runs, so the index and the browser always agree |

```sh
cd search && npm ci
node build.js --out /tmp/index                             # every page, about 5 minutes
node build.js --out /tmp/index --previous /tmp/index       # only pages that changed
PUSH=0 ./publish.sh                                        # commit without pushing
npm test
npm run test:browser      # needs Playwright: npm i --no-save playwright && npx playwright install chromium
```

The schedule and the dispatch only work once the workflow is on `main`. Until
then, run `./publish.sh` from any clone that can push.

## What is in it

- `records.json`: every page without its transcript (title, type, speaker, date,
  series, thumbnail, headings, text), plus leaders and FAQs as records of their
  own, and each page's sitemap date.
- `terms/<letter>.json`: which transcript paragraphs say each word, split by first
  letter. `refs.json` is the same for Scripture references. Very common words
  are left out.
- `thumbs/<key>.webp`: a 256px copy of each picture, about 5 KB instead of 110,
  because Webflow makes no small version of these. Missing ones fall back to the original.
- `sermons/<slug>.json`: one transcript, `[[seconds, text]]`, for snippets, exact
  phrases, and links to the moment (`#t=`).
- `manifest.json`: the commit that holds the files above.

FAQ answers are searchable as part of the page they are on, not as results of their own.
Pages marked noindex, `/search-staging`, and a few utility pages are left out.
The list is `PRIVATE` in `site-search.js`.

## Why it is served this way

jsDelivr caches a file on a branch for up to 12 hours, and tells browsers to
keep it for 7 days. A file at a full commit SHA never changes, so it is cached
for a year. So each publish makes two commits: the data, then a 60-byte
`manifest.json` with the data's SHA. The client asks for the manifest past the
browser's cache and takes everything else from that SHA. Nobody ever mixes two
builds, a repeat visit downloads only the manifest again, and only that one small file
can be out of date. The Action purges it after a push.

If jsDelivr fails or takes over 4 seconds, the client gets the same file from
raw.githubusercontent.com.

## Freshness

A page's `lastmod` in Webflow's sitemap moves when that page or CMS item
changes, not on every publish. So:

- The Action reads only pages whose date moved. On Mondays it reads them all,
  because some changes move no date: a template edit, or a renamed speaker.
- When search opens, the client compares `/sitemap.xml` with the index. It reads
  new or changed pages itself (12 at most, new ones first, two at a time, at low
  priority), keeps them for the tab, and hides pages that are gone. A missing
  sitemap, or one with less than half the pages, is ignored.
- Publishing the whole site refreshes the sitemap at once. Publishing single CMS
  items, as the sermon sync does, does not: Webflow can serve the old sitemap for
  up to 12 more hours. Pages that list sermons do refresh, so the client also
  looks for unknown sermons in the current page's links and on `/media`. New
  sermons are therefore found right away; an edit or a removal made that way can
  take until the sitemap refreshes.

## When it refuses to publish

`build.js` exits without writing if there are too few sermons, transcripts,
pages, leaders, or FAQs (`FLOOR`), if any of them fell by over 10% since the last
index, if more than 2% of pages could not be read, or if a sample of titles and
spoken phrases does not find its own sermon. If the drop is real, run the
workflow with **force**.

It waits a second between pages. The site's robots.txt asks for `Crawl-delay: 10`,
which is aimed at search engines; `--delay 10000` honours it, at 36 minutes for a
full build.

## Ranking

Title, then speaker, series, and Scripture, then headings, then page text, then
transcript, then newest. Misspellings count only when a word as typed is
(nearly) unknown to the site, so "grave" does not bring up every "Grace". Words
in quotes must appear exactly, checked against the transcript itself for up to 80
sermons. With no exact answer it tries the words anywhere in one sermon, then
drops the last words.

The whole client is about 17 KB compressed, comments included (11 KB minified).
MiniSearch was the alternative. It cannot load its index in pieces, which the
transcripts need, and the Scripture, phrase, snippet, and transcript parts would
still have to be written around it.
