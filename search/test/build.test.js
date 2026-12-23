import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { assemble, check, core, crawl } from '../build.js';
import { makeSite, sitemap } from './site.mjs';

const floor = { sermons: 10, transcripts: 10, people: 2 };
let server, site, hits, fixture;
test.before(async () => {
  server = createServer((req, res) => {
    hits.push(req.url);
    const body = req.url === '/sitemap.xml' ? sitemap(fixture.mods) : fixture.pages[req.url];
    res.writeHead(body ? 200 : 404).end(body);
  });
  await new Promise((r) => server.listen(0, r));
  site = `http://127.0.0.1:${server.address().port}`;
});
test.beforeEach(() => { hits = []; fixture = makeSite(); });
test.after(() => server.close());

const build = async (previous) => {
  const got = await crawl({ site, delay: 0, code: 'x', previous });
  const files = assemble({ ...got, code: 'x' });
  return { ...got, files, records: JSON.parse(files['records.json']) };
};
const asPrevious = ({ pages, records }) => ({ pages, records });
const indexOf = ({ files, records }) => new core.Index(records, async (p) => JSON.parse(files[p]));
const find = async (index, q, opts) => (await index.search(q, opts)).hits.map((h) => h.item.title);

test('reads pages: sermons, people, FAQs, resources, and no chrome', async () => {
  const { records } = await build();
  const by = (t) => records.items.find((i) => i.title === t);
  assert.deepEqual(by('Hail to the King!'), {
    type: 'sermon', title: 'Hail to the King!', url: '/media/hail-to-the-king-1-timothy-1-12-17', speaker: 'Andy Naselli',
    date: '2025-02-02', series: '1 Timothy', image: '/img/2025-02-02.jpg', paras: 3 });
  assert.equal(by("Love the Lord's Standard").type, 'conference');
  assert.equal(by('Do Not Gossip').type, 'exhortation');
  assert.equal(by('Tom Dodds').url, '/about/leadership?bio=tom-dodds');
  assert.equal(by('Tom Dodds').body[0][2], 'Tom plants churches. Second paragraph.');
  assert.equal(records.items.filter((i) => i.title === 'What should I wear?').length, 0);
  assert.equal(records.items.find((i) => i.title === 'Sundays').body.filter((s) => s[0] === 'What should I wear?').length, 1);
  assert.equal(by('Our Liturgy').date, '2024-10-07');
  assert.equal(by('Our Liturgy').speaker, 'Tom Dodds');
  assert.deepEqual(by('Beliefs').body[0], ['Scripture', 'scripture', 'The Bible is infallible.']);
  const all = JSON.stringify(records);
  for (const w of ['navigationword', 'footerword', 'hiddenword', 'stagingword']) assert.ok(!all.includes(w), w);
  assert.ok('/secret' in records.pages, 'a noindex page is known, so the client does not read it again');
  assert.ok(!('/search-staging' in records.pages));
});

test('an unchanged site gives the same bytes, and fetches only the sitemap', async () => {
  const a = await build();
  hits = [];
  const b = await build(asPrevious(a));
  assert.deepEqual(hits, ['/sitemap.xml']);
  assert.deepEqual(b.files, a.files);
  hits = [];
  fixture.mods['/'] = '2026-12-02T00:00:00.000Z';
  await build(asPrevious(a));
  assert.deepEqual(hits, ['/sitemap.xml', '/']);
});

test('refuses a small or broken index', async () => {
  const good = await build();
  assert.deepEqual((await check({ files: good.files, floor })).problems, []);
  assert.ok((await check({ files: good.files })).problems.length > 0, 'the real floor is far higher');
  for (const p of Object.keys(fixture.pages)) if (p.startsWith('/media/')) fixture.pages[p] = fixture.pages[p].replace('data-transcript="true"', '');
  const bad = await build();
  const { problems } = await check({ files: bad.files, floor, previous: asPrevious(good) });
  assert.ok(problems.includes('transcripts fell from 20 to 0'), problems.join('; '));
  assert.ok((await check({ files: good.files, floor, failed: ['/a', '/b', '/c'] })).problems.length > 0);
});

test('search: ranking, typos, prefixes, Scripture, phrases', async () => {
  const index = indexOf(await build());
  assert.equal((await find(index, 'justification'))[0], 'Raised for Our Justification');
  for (const q of ['justifcation', 'jsutification', 'justif', 'Justifcat']) assert.equal((await find(index, q))[0], 'Raised for Our Justification', q);
  for (const q of ['naselli', 'nasseli', 'naseli', 'nasel']) assert.equal((await find(index, q))[0], 'Andy Naselli', q);
  assert.deepEqual(await find(index, 'doug wilson'), ["Love the Lord's Standard"]);
  for (const q of ['1 tim 1', '1 Timothy 1', 'First Timothy 1', '1 timoty 1']) assert.deepEqual(await find(index, q), ['The Charge to Reject False Teaching', 'Hail to the King!'], q);
  for (const q of ['1 Timothy 1:18', '1 tim 1:19', '1 tim 1 18-20']) assert.deepEqual(await find(index, q), ['The Charge to Reject False Teaching'], q);
  assert.deepEqual(await find(index, 'rom 4:24'), ['Raised for Our Justification']);
  assert.deepEqual(await find(index, '1 cor 11'), ['Our Liturgy']);
  assert.deepEqual(await find(index, 'propitiation'), ['Hail to the King!']);
  assert.deepEqual(await find(index, '"fight the good fight"'), ['Hail to the King!']);
  assert.deepEqual(await find(index, '“what about my”'), ['Sundays']);
  assert.equal((await find(index, 'fight the good fight'))[0], 'Hail to the King!');
  assert.deepEqual(await find(index, 'qqqqq zzzzz'), []);
  assert.deepEqual(await find(index, '***'), []);
  assert.ok((await find(index, 'gossip', { filter: 'exhortation' })).includes('Do Not Gossip'));
  assert.deepEqual(await find(index, 'gossip', { filter: 'resource' }), []);
  const relaxed = await index.search('gossip qqqqq');
  assert.ok(relaxed.relaxed && relaxed.hits[0].item.title === 'Do Not Gossip');
  assert.equal((await index.search('psalms')).hits[0].item.title, 'Singing the Psalms, Week 15', 'newest first among equals');
});

test('snippets link to the moment, and to the section', async () => {
  const index = indexOf(await build());
  let r = await index.search('propitiation'), s = await index.snippet(r.hits[0], r.parsed);
  const [, t] = s.url.split('#t=');
  assert.ok(+t > 61 && +t < 100, s.url);
  assert.deepEqual(s.parts.filter((p) => p[1]).map((p) => p[0]), ['propitiation']);
  r = await index.search('election'); s = await index.snippet(r.hits[0], r.parsed);
  assert.equal(s.url, '/about/beliefs#election');
});

