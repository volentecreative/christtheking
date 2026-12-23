// A small site with the live one's markup, for the tests.
const page = (title, body, head = '') => `<!DOCTYPE html><html><head><title>${title} | Christ the King Church</title>${head}</head><body><div class="page-wrapper">
<nav class="navbar">navigationword <a href="/media/do-not-gossip">Learn</a></nav>${body}<footer class="footer">footerword</footer></div></body></html>`;

const sermon = ({ title, genre = 'Sermon', speaker = 'Andy Naselli', date, series = '', said }) => page(title, `
<section><h1>${title}</h1><div class="media-byline"><div class="contributor_content"><p>${speaker}</p><p>Pastor</p></div></div>
<div data-transcript="true" class="w-richtext">${said.map(([t, text]) => `<p><a href="#t=${t}">${Math.floor(t / 60)}:00</a> ${text}</p>`).join('\n')}</div></section>`,
`<script type="application/ld+json">${JSON.stringify({ '@graph': [{
  '@type': 'VideoObject', name: title.replace(/'/g, '&#39;'), genre, thumbnailUrl: `/img/${date}.jpg`, uploadDate: `${date}T10:00:00-06:00`,
  contributor: { name: speaker }, isPartOf: { name: series } }] })}</script>`);

const person = (key, name, role, bio) => `<article><h3>${name}</h3><div vci-modal="drawer" vci-modal-param="bio" vci-modal-key="${key}">
<div class="modal_header"><h2 vci-modal="title">${name}</h2><p>${role}</p></div><img src="/img/${key}.webp"><div class="rich-text"><p>${bio}</p><p>Second paragraph.</p></div></div></article>`;
const faq = (q, a) => `<div class="faq_item"><div class="faq_question">${q}</div><div class="faq_answer-text"><p>${a}</p></div>
<div class="faq_static"><div class="faq_question">${q}</div><div class="faq_answer-text"><p>${a}</p></div></div></div>`;

const filler = 'Grace and mercy to the congregation this morning as we open the word together.';
export function makeSite() {
  const pages = {
    '/': page('Christ the King Church', '<main><h1>Welcome</h1><p>We meet in Stillwater.</p></main>'),
    '/about/leadership': page('Leadership', `<main><h1>Leadership</h1><h2 id="pastors">Pastors</h2><div class="leadership_list">
      ${person('andy-naselli', 'Andy Naselli', 'Lead Pastor', 'Andy teaches theology.')}${person('tom-dodds', 'Tom Dodds', 'Pastor', 'Tom plants churches.')}</div></main>`),
    '/about/sundays': page('Sundays', `<main><h1>Sundays</h1><p>Psalm sing begins early.</p>${faq('What should I wear?', 'Some dress formally.')}${faq('What about my kids?', 'Children stay with us.')}</main>`),
    '/about/beliefs': page('Beliefs', '<main><h1>Beliefs</h1><article id="scripture"><h3>Scripture</h3><p>The Bible is <b>in</b>fallible.</p></article><article id="election"><h3>Purpose and Election</h3><p>God purposed from eternity.</p></article></main>'),
    '/resource/our-liturgy': page('Our Liturgy', '<section><article><div class="journal_header"><h1>Our Liturgy</h1><div class="media-meta"><div>October 7, 2024</div></div><div class="contributor_list"><div class="contributor_content"><p>Tom Dodds</p></div></div></div><div class="rich-text"><p>We confess our sins and recite 1 Corinthians 11:23.</p></div></article></section>'),
    '/media': page('Sermons', '<main><h1>Media</h1><div class="w-dyn-list"><a href="/media/do-not-gossip">Do Not Gossip</a></div></main>'),
    '/secret': page('Secret', '<main><h1>Secret</h1><p>hiddenword</p></main>', '<meta name="robots" content="noindex">'),
    '/search-staging': page('Search staging', '<main><h1>Search staging</h1><p>stagingword</p></main>'),
    '/media/hail-to-the-king-1-timothy-1-12-17': sermon({ title: 'Hail to the King!', date: '2025-02-02', series: '1 Timothy', said: [[0.0, filler], [60.5, 'Turn to 1 Timothy 1, verse 12. The propitiation of Christ is our only hope in life. Fight the good fight and hold the faith.'], [120, filler]] }),
    '/media/the-charge-to-reject-false-teaching-1-timothy-1-18-20': sermon({ title: 'The Charge to Reject False Teaching', date: '2025-02-16', series: '1 Timothy', said: [[0.0, 'A good man may fight a very long and weary battle.'], [47, filler]] }),
    '/media/raised-for-our-justification': sermon({ title: 'Raised for Our Justification', date: '2025-04-20', said: [[0.0, filler], [50, 'Paul says in Romans 4, 24-25 that he was raised.']] }),
    '/media/love-the-standard': sermon({ title: "Love the Lord's Standard", speaker: 'Doug Wilson', date: '2026-08-23', genre: 'Conference Session', said: [[0.0, 'Children love what their fathers love, and <img src=x onerror=alert(1)> angle &lt;b&gt;brackets&lt;/b&gt; stay text.']] }),
    '/media/do-not-gossip': sermon({ title: 'Do Not Gossip', speaker: 'Tom Dodds', date: '2026-03-01', genre: 'Exhortation', said: [[0.0, 'Gossip separates close friends. Fight for peace.']] }),
  };
  // Enough sermons for "See all" and "Show more".
  for (let i = 1; i <= 15; i++) pages[`/media/psalms-${i}`] = sermon({ title: `Singing the Psalms, Week ${i}`, date: `2024-01-${String(i).padStart(2, '0')}`, said: [[0.0, `${filler} We sing thanksgiving week ${i}.`]] });
  const mods = Object.fromEntries(Object.keys(pages).map((p) => [p, '2026-12-01T00:00:00.000Z']));
  return { pages, mods, sermon, page };
}
export const sitemap = (mods) => `<?xml version="1.0"?><urlset>${Object.entries(mods).map(([p, m]) => `<url>\n<loc>https://christtheking.build${p === '/' ? '' : p}</loc>\n<lastmod>${m}</lastmod></url>`).join('')}</urlset>`;
