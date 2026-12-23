// The client in a headless browser, against test/harness.html (the markup
// contract) and an index built from test/site.mjs.
//   npm run test:browser      needs Playwright: see README.md
//   NARTHEX=<narthex.min.js>  uses the real modal instead of the stub
//   BROWSER=webkit            Safari's engine
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import * as playwright from 'playwright';
import { assemble, crawl } from '../build.js';
import { makeSite, sitemap } from './site.mjs';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const narthex = process.env.NARTHEX ? readFileSync(process.env.NARTHEX, 'utf8') : read('narthex-stub.js');
const harness = read('harness.html').replace('<!--NARTHEX-->', '<script src="/narthex.js"></script>');
const SHA = 'a'.repeat(40);
let server, base, browser, files, live, hits;

test.before(async () => {
  live = makeSite();
  server = createServer((req, res) => {
    const path = req.url.replace(/[?#].*/, '');
    hits?.push(path);
    const body = { '/harness': harness, '/narthex.js': narthex, '/site-search.js': read('../../webflow/registered/site-search.js'),
      '/sitemap.xml': live.mods && sitemap(live.mods) }[path] ?? (path.startsWith('/img/') ? '' : live.pages[path]);
    res.writeHead(body == null || body === null ? 404 : 200, { 'content-type': path.endsWith('.js') ? 'text/javascript' : path.endsWith('.xml') ? 'application/xml' : 'text/html; charset=utf-8' }).end(body ?? '');
  });
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  files = assemble({ ...(await crawl({ site: base, delay: 0, code: 'x' })), code: 'x' });
  files['manifest.json'] = JSON.stringify({ commit: SHA });
  browser = await playwright[process.env.BROWSER || 'chromium'].launch();
});
test.after(async () => { await browser?.close(); server?.close(); });
test.beforeEach(() => { live = makeSite(); hits = []; });

// cdn / raw: how jsDelivr and GitHub behave, given a path: 'ok', 'down', or milliseconds of delay.
async function open(t, { cdn = () => 'ok', raw = () => 'ok', start = true, url = '/harness', gtag = true, context = {} } = {}) {
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 }, ...context });
  t.after(() => page.close());
  const log = [], errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  for (const [host, how] of [['https://cdn.jsdelivr.net/gh/volentecreative/christtheking@', cdn], ['https://raw.githubusercontent.com/volentecreative/christtheking/', raw]]) {
    await page.route(`${host}**`, async (route) => {
      const [, ref, path] = /^([^/]+)\/(.*)$/.exec(route.request().url().slice(host.length));
      log.push(`${host.includes('jsdelivr') ? 'cdn' : 'raw'} ${path}`);
      assert.equal(ref, path === 'manifest.json' ? 'search-index' : SHA);
      const answer = how(path);
      if (answer === 'down') return route.abort();
      if (answer !== 'ok') await new Promise((r) => setTimeout(r, answer));
      await route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: files[path] }).catch(() => {});
    });
  }
  if (gtag) await page.addInitScript(() => {
    window.sentEvents = JSON.parse(sessionStorage.getItem('sent') || '[]');
    window.gtag = (kind, name, params) => { window.sentEvents.push([kind, name, params]); sessionStorage.setItem('sent', JSON.stringify(window.sentEvents)); };
  });
  await page.goto(base + url);
  const q = {
    page, log,
    input: page.locator('[vci-search="input"]'),
    titles: () => page.$$eval('[vci-search="results"] [vci-search-slot="title"]', (n) => n.map((x) => x.textContent)),
    labels: () => page.$$eval('[vci-search="results"] [vci-search-slot="label"]', (n) => n.map((x) => x.textContent)),
    hidden: (name) => page.$eval(`[vci-search="${name}"]`, (n) => n.hidden),
    settle: () => page.waitForFunction(() => document.querySelector('[vci-search="results"]').getAttribute('aria-busy') === 'false'),
    type: async (text) => { await q.input.fill(text); await page.waitForTimeout(170); await q.settle(); },
    events: (name) => page.evaluate((x) => window.sentEvents.filter((e) => !x || e[1] === x).map((e) => (x ? e[2] : e[1])), name),
    focus: () => page.evaluate(() => { const a = document.activeElement; return a.getAttribute('vci-search') || a.querySelector?.('[vci-search-slot="title"]')?.textContent || a.textContent.trim(); }),
  };
  if (start) { await page.click('#trigger'); await page.waitForTimeout(100); await q.settle(); }
  return q;
}

test('nothing loads until the trigger is hovered, focused, or used', async (t) => {
  const q = await open(t, { start: false });
  await q.page.waitForTimeout(300);
  assert.deepEqual(q.log, []);
  assert.ok(!hits.includes('/sitemap.xml'));
  await q.page.hover('#trigger');
  await q.page.waitForTimeout(100);
  assert.deepEqual(q.log, ['raw manifest.json', 'cdn records.json']);
  await q.page.click('#trigger');
  await q.settle();
  assert.deepEqual(await q.labels(), ['Latest sermons']);
  assert.deepEqual(await q.titles(), ['Raised for Our Justification', 'The Charge to Reject False Teaching', 'Hail to the King!']);
  assert.equal(q.log.length, 2);
  assert.equal(await q.focus(), 'input');
});

test('pages: parent folders shown, questions found through their page', async (t) => {
  const q = await open(t);
  await q.page.click('[vci-search-value="page"]');
  await q.settle();
  assert.ok(!(await q.titles()).some((s) => s.endsWith('?')));
  await q.page.click('[vci-search-value="all"]');
  await q.type('what should i wear');
  assert.equal((await q.titles())[0], 'Sundays');
  assert.equal(await q.page.textContent('[vci-search="results"] [vci-search-slot="meta"]'), 'About');
  assert.match(await q.page.textContent('[vci-search="results"] [vci-search-slot="snippet"]'), /What should I wear\? Some dress/);
  await q.type('nasseli');
  assert.ok(await q.page.$eval('[vci-search="results"] a', (a) => !!a.querySelector('.is-square')));
});

test('results: groups, counts, marks, empty slots, no HTML from data', async (t) => {
  const q = await open(t);
  await q.type('psalms');
  assert.deepEqual(await q.labels(), ['Sermons (15)', 'Pages (1)']);
  assert.equal((await q.titles()).length, 4);
  assert.equal(await q.page.textContent('[data-search-more] p'), 'See all 15 in Sermons');
  assert.equal(await q.page.$eval('[vci-search="results"] mark', (m) => m.className + ' ' + m.textContent), 'search_mark Psalms');
  assert.equal(await q.page.textContent('[vci-search="status"]'), '16 results for psalms');
  await q.type('what should i wear');
  assert.ok(await q.page.$eval('[vci-search="results"] a', (a) => a.querySelector('[vci-search-slot="image"]').hidden));
  await q.type('brackets stay text');
  assert.deepEqual(await q.titles(), ["Love the Lord's Standard"]);
  assert.match(await q.page.textContent('[vci-search="results"] [vci-search-slot="snippet"]'), /<b>brackets<\/b> stay text/);
  assert.equal(await q.page.$$eval('[vci-search="results"] b', (n) => n.length), 0);
});

test('typos, prefixes, Scripture, speakers, and transcript phrases', async (t) => {
  const q = await open(t);
  for (const [text, first] of [['justifcation', 'Raised for Our Justification'], ['nasseli', 'Andy Naselli'], ['1 tim 1:18', 'The Charge to Reject False Teaching'],
    ['First Timothy 1:12', 'Hail to the King!'], ['doug wil', "Love the Lord's Standard"], ['"fight the good fight"', 'Hail to the King!']]) {
    await q.type(text);
    assert.equal((await q.titles())[0], first, text);
  }
  assert.match(await q.page.getAttribute('[vci-search="results"] a', 'href'), /^\/media\/hail-to-the-king-1-timothy-1-12-17#t=\d+$/);
  assert.match(await q.page.textContent('[vci-search="results"] [vci-search-slot="meta"]'), /^Andy Naselli · Feb 2, 2025 · at 1:\d\d$/);
  assert.equal(await q.page.textContent('[vci-search="results"] mark'), 'Fight the good fight');
});

test('no results, then clear', async (t) => {
  const q = await open(t);
  assert.equal(await q.hidden('clear'), true);
  await q.type('  qqqqq ');
  assert.equal(await q.hidden('empty'), false);
  assert.equal(await q.page.textContent('[vci-search="empty"] [vci-search-slot="query"]'), 'qqqqq');
  assert.deepEqual(await q.titles(), []);
  await q.page.click('[vci-search="clear"]');
  await q.settle();
  assert.deepEqual([await q.hidden('empty'), await q.hidden('clear'), await q.input.inputValue(), await q.focus()], [true, true, '', 'input']);
  assert.deepEqual(await q.labels(), ['Latest sermons']);
});

test('filters, See all, and Show more', async (t) => {
  const q = await open(t);
  const on = () => q.page.$$eval('[vci-search="filter"][aria-pressed="true"].is-active', (n) => n.map((x) => x.getAttribute('vci-search-value')));
  assert.deepEqual(await on(), ['all']);
  await q.type('psalms');
  await q.page.click('[data-search-more]');
  await q.settle();
  assert.deepEqual(await on(), ['sermon']);
  assert.equal((await q.titles()).length, 12);
  await q.page.click('[data-search-more]');
  await q.settle();
  assert.equal((await q.titles()).length, 15);
  await q.page.click('[vci-search-value="exhortation"]');
  await q.settle();
  assert.equal(await q.hidden('empty'), false);
  await q.type('');
  assert.deepEqual(await q.titles(), ['Do Not Gossip']);
  await q.page.click('[vci-search-value="person"]');
  await q.settle();
  assert.deepEqual(await q.labels(), ['People']);
});

test('keyboard: shortcuts, arrows, scrolling inside the box, Enter', async (t) => {
  const q = await open(t, { start: false }), key = (k) => q.page.keyboard.press(k);
  await q.page.focus('#other');
  await key('/');
  assert.equal(await q.page.inputValue('#other'), '/');
  await key('Control+k');
  assert.equal(await q.page.evaluate(() => window.vci.modal.isOpen('search')), false);
  await q.page.evaluate(() => document.activeElement.blur());
  await key('/');
  await q.page.waitForTimeout(100); await q.settle();
  assert.deepEqual([await q.focus(), await q.input.inputValue()], ['input', '']);
  await key('Escape');
  await q.page.evaluate(() => document.activeElement.blur());
  await key('Meta+k');
  await q.page.waitForTimeout(100); await q.settle();
  assert.equal(await q.focus(), 'input');

  await q.type('psalms');
  await q.page.click('[data-search-more]'); await q.settle();
  assert.equal(await q.focus(), 'input');
  const active = () => q.page.$$eval('[vci-search="results"] .is-active [vci-search-slot="title"]', (n) => n.map((x) => x.textContent));
  await key('ArrowDown');
  assert.deepEqual(await active(), ['Singing the Psalms, Week 15']);
  for (let i = 0; i < 9; i++) await key('ArrowDown');
  assert.deepEqual(await active(), ['Singing the Psalms, Week 6']);
  const where = await q.page.evaluate(() => { const b = document.querySelector('[vci-search="results"]'), r = b.querySelector('.is-active').getBoundingClientRect(), c = b.getBoundingClientRect(); return [b.scrollTop > 0, r.top >= c.top - 1 && r.bottom <= c.bottom + 1, scrollY]; });
  assert.deepEqual(where, [true, true, 0]);
  for (let i = 0; i < 10; i++) await key('ArrowUp');
  assert.deepEqual([await q.focus(), await active()], ['input', []]);
  await q.page.hover('[vci-search="results"] a >> nth=1');
  assert.deepEqual(await active(), ['Singing the Psalms, Week 14']);
  await key('ArrowDown');
  await Promise.all([q.page.waitForURL('**/media/psalms-13'), key('Enter')]);
});

test('Enter in the field opens the top result', async (t) => {
  const q = await open(t);
  await q.type('justification');
  await Promise.all([q.page.waitForURL('**/media/raised-for-our-justification'), q.page.keyboard.press('Enter')]);
});

test('a stale index heals from the sitemap: new, changed, and removed pages', async (t) => {
  const now = '2026-12-20T00:00:00.000Z';
  live.pages['/media/brand-new'] = live.sermon({ title: 'Brand New Sermon', date: '2026-12-20', said: [[0.0, 'Hello.'], [30, 'A word about zucchini gardens.']] });
  live.mods['/media/brand-new'] = now;
  live.pages['/media/do-not-gossip'] = live.pages['/media/do-not-gossip'].replaceAll('Do Not Gossip', 'Guard Your Tongue').replace('close friends', 'neighbours');
  live.mods['/media/do-not-gossip'] = now;
  delete live.pages['/media/raised-for-our-justification'];
  delete live.mods['/media/raised-for-our-justification'];
  const q = await open(t);
  await q.page.waitForFunction(() => document.querySelector('[vci-search="results"]').textContent.includes('Brand New Sermon'));
  assert.equal((await q.titles())[0], 'Brand New Sermon');
  assert.deepEqual(hits.filter((h) => h.startsWith('/media/')).sort(), ['/media/brand-new', '/media/do-not-gossip']);
  await q.type('zucchini');
  assert.deepEqual(await q.titles(), ['Brand New Sermon']);
  assert.match(await q.page.getAttribute('[vci-search="results"] a', 'href'), /^\/media\/brand-new#t=30$/);
  await q.type('neighbours');
  assert.deepEqual(await q.titles(), ['Guard Your Tongue']);
  await q.type('separates friends');
  assert.equal(await q.page.textContent('[vci-search="status"]'), 'No exact match. Showing 1 result for part of your search');
  await q.type('justification');
  assert.deepEqual(await q.titles(), []);
  // The next page in this tab reuses what was read.
  hits = [];
  await q.page.goto(`${base}/harness?modal=search`);
  await q.page.waitForFunction(() => document.querySelector('[vci-search="results"]').textContent.includes('Brand New Sermon'));
  assert.deepEqual(hits.filter((h) => h.startsWith('/media/')), []);
});

test('a sitemap older than the site: new sermons come from the sermon list, and none are hidden', async (t) => {
  live.pages['/media/brand-new'] = live.sermon({ title: 'Brand New Sermon', date: '2026-12-20', said: [[0.0, 'Hello.']] });
  live.pages['/media'] = live.pages['/media'].replace('<a ', '<a href="/media/brand-new">Brand New Sermon</a><a ');
  delete live.mods['/media/raised-for-our-justification'];
  for (const p of Object.keys(live.mods)) live.mods[p] = '2026-11-01T00:00:00.000Z';
  const q = await open(t);
  await q.page.waitForFunction(() => document.querySelector('[vci-search="results"]').textContent.includes('Brand New Sermon'));
  await q.type('justification');
  assert.deepEqual(await q.titles(), ['Raised for Our Justification']);
});

test('a mass republish is capped, and a missing or broken sitemap is ignored', async (t) => {
  for (const p of Object.keys(live.mods)) live.mods[p] = '2026-12-25T00:00:00.000Z';
  let q = await open(t);
  await q.page.waitForTimeout(900);
  const read = new Set(hits.filter((h) => live.pages[h]));
  read.delete('/media'); // always read, for its list
  assert.ok(read.size >= 11 && read.size <= 12, String(read.size));
  for (const mods of [null, { '/': '2026-12-25T00:00:00.000Z' }]) {
    live.mods = mods;
    q = await open(t);
    await q.page.waitForTimeout(500);
    await q.type('justification');
    assert.deepEqual(await q.titles(), ['Raised for Our Justification']);
  }
});

test('jsDelivr down: GitHub serves it. Slow: whichever answers first', async (t) => {
  let q = await open(t, { cdn: () => 'down' });
  await q.type('propitiation');
  assert.deepEqual(await q.titles(), ['Hail to the King!']);
  assert.ok(q.log.includes('raw terms/p.json'));
  q = await open(t, { raw: () => 'down' });
  assert.ok((await q.titles()).length);
  assert.deepEqual(q.log.slice(0, 3), ['raw manifest.json', 'cdn manifest.json', 'cdn records.json']);
  q = await open(t, { cdn: () => 6000, start: false });
  await q.page.click('#trigger');
  await q.page.waitForSelector('[vci-search="results"] a', { timeout: 15000 });
  assert.ok(q.log.includes('raw records.json'));
});

test('slow transcripts: titles first, then the rest; an old answer never lands on a new query', async (t) => {
  const q = await open(t, { cdn: (p) => (p.startsWith('terms/') ? 900 : 'ok') });
  await q.input.fill('fight');
  await q.page.waitForTimeout(500);
  assert.equal(await q.hidden('empty'), true, 'no "no results" while transcripts are on the way');
  assert.equal(await q.page.getAttribute('[vci-search="results"]', 'aria-busy'), 'true');
  await q.input.fill('gossip');
  await q.page.waitForTimeout(450);
  assert.deepEqual(await q.titles(), ['Do Not Gossip']);
  await q.settle();
  assert.deepEqual(await q.titles(), ['Do Not Gossip']);
});

test('everything down: says so, and the next open tries again', async (t) => {
  let up = false;
  const how = () => (up ? 'ok' : 'down');
  const q = await open(t, { cdn: how, raw: how });
  assert.equal(await q.hidden('error'), false);
  await q.type('gossip');
  assert.deepEqual([await q.hidden('error'), await q.hidden('empty')], [false, true]);
  await q.page.waitForTimeout(1300);
  assert.deepEqual(await q.events(), ['search_open', 'search_error']);
  assert.deepEqual(await q.events('search_error'), [{ stage: 'manifest' }]);
  up = true;
  await q.page.keyboard.press('Escape');
  await q.page.click('#trigger');
  await q.page.waitForSelector('[vci-search="results"] a');
  assert.equal(await q.hidden('error'), true);
});

test('a shard that will not load is an error, not zero results', async (t) => {
  const how = (p) => (p.startsWith('terms/') ? 'down' : 'ok');
  const q = await open(t, { cdn: how, raw: how });
  await q.type('propitiation');
  await q.page.waitForTimeout(1300);
  assert.deepEqual([await q.hidden('error'), await q.hidden('empty')], [false, true]);
  assert.deepEqual(await q.events(), ['search_open', 'search_error']);
  assert.deepEqual(await q.events('search_error'), [{ stage: 'shard' }]);
  await q.type('justification');
  assert.deepEqual([await q.titles(), await q.hidden('error')], [['Raised for Our Justification'], true]);
});

test('analytics: one search per settled query, no repeats', async (t) => {
  const q = await open(t);
  await q.input.pressSequentially('Gossip', { delay: 220 });
  await q.page.waitForTimeout(1000);
  assert.deepEqual(await q.events('search'), []);
  await q.page.waitForTimeout(600);
  const one = { search_term: 'gossip', results_count: 1, search_filter: 'all' };
  assert.deepEqual(await q.events(), ['search_open', 'search']);
  assert.deepEqual(await q.events('search'), [one]);
  await q.type('gossi');
  await q.type(' GOSSIP ');
  await q.page.waitForTimeout(1300);
  assert.deepEqual(await q.events('search'), [one]);
  await q.page.click('[vci-search-value="resource"]');
  await q.page.waitForTimeout(1400);
  assert.deepEqual(await q.events('search'), [one, { search_term: 'gossip', results_count: 0, search_filter: 'resource' }]);
  assert.deepEqual(await q.events('search_no_results'), [{ search_term: 'gossip', search_filter: 'resource' }]);
  // A new open counts again, and closing sends what had not settled yet.
  await q.page.keyboard.press('Escape');
  await q.page.evaluate(() => document.activeElement.blur());
  await q.page.keyboard.press('/');
  await q.settle();
  await q.page.click('[vci-search-value="all"]');
  await q.type('gossip');
  await q.page.keyboard.press('Escape');
  assert.deepEqual((await q.events('search')).at(-1), one);
  assert.deepEqual(await q.events('search_open'), [{ method: 'button' }, { method: 'shortcut' }]);
  assert.ok(!q.page.url().includes('gossip'));
});

test('analytics: search, then search_select; and select from the latest list', async (t) => {
  let q = await open(t);
  await q.type('psalms');
  await Promise.all([q.page.waitForURL('**/media/psalms-14'), q.page.click('[vci-search="results"] a >> nth=1')]);
  assert.deepEqual(await q.events(), ['search_open', 'search', 'search_select']);
  assert.deepEqual(await q.events('search_select'), [{ search_term: 'psalms', search_filter: 'all', result_type: 'sermon',
    result_title: 'Singing the Psalms, Week 14', result_path: '/media/psalms-14', result_position: 2 }]);
  q = await open(t);
  // Counted, but not followed: a headless browser may open it in this very tab.
  await q.page.evaluate(() => { window.sentEvents.length = 0; document.addEventListener('auxclick', (e) => e.preventDefault()); });
  await q.page.click('[vci-search="results"] a >> nth=2', { button: 'middle' });
  assert.deepEqual(await q.events(), ['search_select']);
  assert.deepEqual((await q.events('search_select'))[0].search_term, '(none)');
  await q.type('gossip');
  await Promise.all([q.page.waitForURL('**/media/do-not-gossip'), q.page.keyboard.press('Enter')]);
  assert.deepEqual(await q.events(), ['search_select', 'search', 'search_select']);
});

test('analytics: redaction, short terms, and no gtag', async (t) => {
  let q = await open(t);
  for (const text of ['me@example.com', 'call (651) 555-0100', 'g', 'x'.repeat(150)]) { await q.type(text); await q.page.waitForTimeout(1300); }
  assert.deepEqual((await q.events('search')).map((e) => e.search_term), ['(redacted)', 'x'.repeat(100)]);
  await q.type('1 tim 1:18-20');
  await q.page.waitForTimeout(1300);
  assert.equal((await q.events('search')).at(-1).search_term, '1 tim 1:18-20');
  q = await open(t, { gtag: false });
  await q.type('gossip');
  await q.page.waitForTimeout(1300);
  assert.equal(await q.page.evaluate(() => typeof window.gtag + typeof window.dataLayer), 'undefinedundefined');
  await Promise.all([q.page.waitForURL('**/media/do-not-gossip'), q.page.keyboard.press('Enter')]);
});

test('phones: Search on the keyboard shows the results instead of opening one', async (t) => {
  const q = await open(t, { context: { hasTouch: true, isMobile: true, viewport: { width: 390, height: 800 } } });
  await q.type('gossip');
  await q.page.keyboard.press('Enter');
  await q.page.waitForTimeout(200);
  assert.ok(q.page.url().includes('/harness'));
  assert.notEqual(await q.focus(), 'input');
});
