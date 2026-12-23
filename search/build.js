// Builds the site search index: reads sitemap.xml and the public pages, writes
//   records.json          every page, without transcripts
//   terms/<letter>.json   the transcript index, split by first letter (refs.json: Scripture)
//   sermons/<slug>.json   each transcript, [[seconds, text]]
//   thumbs/<key>.webp     a small copy of each picture, for the results list
// The code that reads pages and splits words is the browser's own
// (webflow/registered/site-search.js), so the two cannot disagree.
//
//   node build.js --out <dir> [--previous <dir>] [--full] [--site <origin>] [--delay <ms>] [--force]
//
// --previous  the last index: only pages whose lastmod moved are fetched again,
//             and the new index is compared with it before it is written.
// --full      fetch everything anyway. --force  write it despite a failed check.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseHTML } from 'linkedom';
import sharp from 'sharp';

const CLIENT = new URL('../webflow/registered/site-search.js', import.meta.url);
(0, eval)(readFileSync(CLIENT, 'utf8')); // with no document it only defines globalThis.ctkSearch
export const core = globalThis.ctkSearch;

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const slug = (item) => item.url.replace(/^\/media\//, '');

async function get(url) {
  for (let attempt = 1; ; attempt++) {
    let error;
    try {
      const r = await fetch(url, { headers: { 'user-agent': 'ctk-site-search (+https://github.com/volentecreative/christtheking)' }, signal: AbortSignal.timeout(30000) });
      if (r.ok) return await r.text();
      if (r.status === 404 || r.status === 410) return null;
      error = new Error(`HTTP ${r.status}`);
    } catch (e) { error = e; }
    if (attempt === 3) throw error;
    await sleep(attempt * 3000);
  }
}

function readPrevious(dir) {
  if (!dir || !existsSync(join(dir, 'records.json'))) return null;
  const records = readJson(join(dir, 'records.json')), pages = new Map();
  for (const path of Object.keys(records.pages)) pages.set(path, { items: [], paras: null });
  for (const item of records.items) {
    const page = pages.get(item.url.replace(/\?.*$/, ''));
    const { paras, ...rest } = item;
    if (paras) page.paras = readJson(join(dir, 'sermons', `${slug(item)}.json`));
    page.items.push(rest);
  }
  return { records, pages };
}

// { pages: Map(path → { items, paras }), mods, failed: [path] }
export async function crawl({ site, delay = 1000, previous, full, code, log = () => {} }) {
  const xml = await get(`${site}/sitemap.xml`);
  const mods = core.readSitemap(xml || ''), pages = new Map(), failed = [];
  const reuse = !full && previous?.records.code === code;
  let fetched = 0;
  for (const path of Object.keys(mods).sort()) {
    const old = previous?.pages.get(path);
    if (reuse && old && mods[path] && previous.records.pages[path] === mods[path]) { pages.set(path, old); continue; }
    if (fetched++) await sleep(delay);
    try {
      const html = await get(site + path);
      if (html === null) { log(`gone: ${path}`); delete mods[path]; continue; }
      pages.set(path, core.extract(parseHTML(html).document, path));
    } catch (e) {
      log(`failed: ${path} (${e.message})`);
      failed.push(path);
      // Keep the last good copy, under its old date so the next run tries again.
      if (old) { pages.set(path, old); mods[path] = previous.records.pages[path]; } else delete mods[path];
    }
  }
  log(`${Object.keys(mods).length} pages, ${fetched} fetched, ${failed.length} failed`);
  return { pages, mods, failed };
}

// { file name: contents }, the same bytes for the same pages.
export function assemble({ pages, mods, code }) {
  const rows = [];
  for (const path of [...pages.keys()].sort()) {
    pages.get(path).items.forEach((item, i) => rows.push({ item, paras: i ? null : pages.get(path).paras }));
  }
  // Oldest sermon first, so a new one adds paragraph numbers at the end.
  rows.sort((a, b) => ((a.item.date || '') < (b.item.date || '') ? -1 : (a.item.date || '') > (b.item.date || '') ? 1 : 0));

  const files = {}, shards = {}, items = [];
  let n = 0;
  for (const { item, paras } of rows) {
    items.push(paras ? { ...item, paras: paras.length } : item);
    if (!paras) continue;
    files[`sermons/${slug(item)}.json`] = JSON.stringify(paras);
    for (const [, text] of paras) {
      for (const [shard, keys] of Object.entries(core.paraKeys(text))) {
        for (const key of keys) ((shards[shard] ??= new Map()).get(key) ?? shards[shard].set(key, []).get(key)).push(n);
      }
      n++;
    }
  }
  // Every shard exists, so a word with a rare first letter is a miss and not an error.
  for (const shard of [...'0abcdefghijklmnopqrstuvwxyz', core.REF_SHARD]) {
    const words = shards[shard] ?? new Map();
    files[`terms/${shard}.json`] = JSON.stringify(Object.fromEntries([...words.keys()].sort().map((w) => [w, core.pack(words.get(w))])));
  }
  const sorted = Object.fromEntries(Object.keys(mods).sort().map((p) => [p, mods[p]]));
  files['records.json'] = JSON.stringify({ code, pages: sorted, items });
  return files;
}

// Results show pictures 104px wide, people square; Webflow only has them full size. A picture
// that cannot be had keeps no thumb, and the client uses the original.
export async function thumbnails(pages, dir, log = () => {}) {
  mkdirSync(dir, { recursive: true });
  const items = [...pages.values()].flatMap((p) => p.items).filter((i) => i.image), queue = [...items], keep = new Set();
  const work = async () => {
    for (let item; (item = queue.pop());) {
      const square = item.type === 'person', key = createHash('sha256').update(item.image + (square ? ' square' : '')).digest('hex').slice(0, 16), file = join(dir, `${key}.webp`);
      delete item.thumb;
      try {
        if (!existsSync(file)) {
          const r = await fetch(item.image, { signal: AbortSignal.timeout(30000) });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          writeFileSync(file, await sharp(Buffer.from(await r.arrayBuffer())).resize(256, square ? 256 : 144).webp({ quality: 65 }).toBuffer());
        }
        item.thumb = key;
        keep.add(`${key}.webp`);
      } catch (e) { log(`no thumbnail for ${item.url} (${e.message})`); }
    }
  };
  await Promise.all([work(), work(), work(), work()]);
  for (const name of readdirSync(dir)) if (!keep.has(name)) rmSync(join(dir, name));
  log(`${keep.size} thumbnails`);
}

const tally = (items) => ({
  sermons: items.filter((i) => i.url.startsWith('/media/')).length,
  transcripts: items.filter((i) => i.paras).length,
  resources: items.filter((i) => i.type === 'resource').length,
  pages: items.filter((i) => i.type === 'page').length,
  people: items.filter((i) => i.type === 'person').length,
});
// The least a healthy index of this site has. A markup change that hides, say,
// every transcript shows up here before it reaches a visitor.
export const FLOOR = { sermons: 150, transcripts: 140, resources: 6, pages: 8, people: 3 };

// The eight words in a row that carry the most: what someone would remember.
function distinctive(paras) {
  const words = core.words(paras[paras.length >> 1][1]);
  const runs = words.map((_, i) => words.slice(i, i + 8)).filter((r, i) => !i || r.length === 8);
  return runs.sort((a, b) => b.join('').length - a.join('').length)[0].join(' ');
}

// Reasons not to publish, empty when it is fine.
export async function check({ files, failed = [], previous, floor = FLOOR }) {
  const records = JSON.parse(files['records.json']), now = tally(records.items), problems = [];
  for (const [kind, least] of Object.entries(floor)) if (now[kind] < least) problems.push(`only ${now[kind]} ${kind}, expected at least ${least}`);
  if (previous) {
    const before = tally(previous.records.items);
    for (const kind of ['sermons', 'transcripts', 'resources', 'pages']) {
      if (now[kind] < before[kind] * 0.9 - 1) problems.push(`${kind} fell from ${before[kind]} to ${now[kind]}`);
    }
  }
  if (failed.length > Math.max(2, Object.keys(records.pages).length * 0.02)) problems.push(`${failed.length} pages could not be read`);
  const sermons = records.items.filter((i) => i.url.startsWith('/media/'));
  const blank = records.items.filter((i) => !i.title).length, undated = sermons.filter((i) => !i.date).length;
  if (blank) problems.push(`${blank} records have no title`);
  if (undated > sermons.length * 0.05) problems.push(`${undated} sermons have no date`);

  // And it has to work: titles and spoken words find their own sermon.
  const index = new core.Index(records, async (path) => JSON.parse(files[path]));
  const heard = sermons.filter((i) => i.paras), step = Math.max(1, Math.floor(heard.length / 8));
  for (let i = 0; i < heard.length; i += step) {
    const item = heard[i], said = distinctive(JSON.parse(files[`sermons/${slug(item)}.json`]));
    const byTitle = (await index.search(item.title)).hits.slice(0, 5), bySpeech = (await index.search(`"${said}"`)).hits;
    if (!byTitle.some((h) => h.item.title === item.title)) problems.push(`"${item.title}" does not find itself`);
    if (!bySpeech.some((h) => h.item.url === item.url)) problems.push(`"${said}" does not find ${item.url}`);
  }
  return { problems, now };
}

async function main() {
  const { values: a } = parseArgs({ options: {
    out: { type: 'string' }, previous: { type: 'string' }, site: { type: 'string', default: 'https://christtheking.build' },
    delay: { type: 'string', default: '1000' }, full: { type: 'boolean' }, force: { type: 'boolean' },
  } });
  if (!a.out) throw new Error('--out <dir> is required');
  // A change to how pages are read makes the last index's records stale.
  const code = createHash('sha256').update(readFileSync(CLIENT)).update(readFileSync(fileURLToPath(import.meta.url))).digest('hex').slice(0, 12);
  const previous = readPrevious(a.previous);
  const { pages, mods, failed } = await crawl({ site: a.site, delay: +a.delay, previous, full: a.full, code, log: console.log });
  await thumbnails(pages, join(a.out, 'thumbs'), console.log);
  const files = assemble({ pages, mods, code });
  const { problems, now } = await check({ files, failed, previous });
  console.log(Object.entries(now).map(([k, n]) => `${n} ${k}`).join(', '));
  if (problems.length) {
    console.error(`Not publishing:\n- ${problems.join('\n- ')}`);
    if (!a.force) process.exit(1);
  }
  for (const dir of ['terms', 'sermons']) {
    rmSync(join(a.out, dir), { recursive: true, force: true });
    mkdirSync(join(a.out, dir), { recursive: true });
  }
  for (const [name, text] of Object.entries(files)) writeFileSync(join(a.out, name), text);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
