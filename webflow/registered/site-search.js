/* Christ the King — site search.
 * Site settings → Custom code → Registered scripts, as `siteSearch`, applied
 * site-wide in the footer. Source of truth: webflow/registered/site-search.js.
 * The index, how it is built and served, and why: search/README.md.
 * Setup and the GA4 events: webflow/README.md, "Site search".
 *
 * No search service: a static index (branch `search-index`, on jsDelivr) is
 * searched in the browser. Nothing is fetched until search is opened or its
 * trigger is hovered or focused. Then: the records (every page, no
 * transcripts), and per query one transcript shard for each word's first letter
 * plus the text of the sermons on screen, for their snippets.
 *
 * MARKUP  (narthex runs the modal: focus trap, Escape, scroll lock)
 *   [vci-modal="dialog"][vci-modal-key="search"]   the host. Inside it:
 *     [vci-search="input"]
 *     [vci-search="clear"]      hidden while the input is empty
 *     [vci-search="filter"]     buttons; vci-search-value = all | sermon |
 *                               exhortation | conference | resource | page | person.
 *                               The current one gets aria-pressed="true" and is-active
 *     [vci-search="results"]    aria-busy="true" while results are on the way
 *     [vci-search="status"]     visually hidden live region
 *     [vci-search="empty"]      no results; [vci-search-slot="query"] gets the query
 *     [vci-search="error"]      optional: the index could not be reached
 *     [vci-search="templates"]  hidden wrapper, cloned from:
 *       [vci-search-template="group"]    slots: label, items, see-all
 *       [vci-search-template="result"]   an <a>; slots: image, title, meta, snippet
 *     A slot is [vci-search-slot="<name>"]. An empty one gets the hidden attribute.
 *     Matched text is wrapped in <mark class="search_mark">. The selected or hovered
 *     result gets is-active. The results element is the one that scrolls.
 *
 * SETTINGS  data-index="<base url>" on the script tag reads the index from there
 *   instead (testing). The folder needs records.json, terms/, and sermons/.
 *
 * The first half (no DOM) is also what search/build.js runs in Node, so the
 * index and the browser split words, read references, and read pages alike. */
(function () {
  'use strict';
  var root = typeof window === 'undefined' ? globalThis : window;
  if (root.ctkSearch) return;

  /* ---------- words ---------- */
  var WORD = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;
  var STOP = {};
  ('a about after again all also am an and any are as at be because been before being but by can could did do does ' +
    'doing don dont down for from get go going had has have he her here him his how i if in into is it its just know ' +
    'let like may me might more much must my no not now of on one or our out over re say says shall should so some than that thats the their them then ' +
    'there these they thing things this those to up us very was we were what when where which who why will with would ' +
    'you your').split(' ').forEach(function (x) { STOP[x] = 1; });

  function norm(s) {
    return s.normalize('NFD').replace(/[\u0300-\u036f'’]/g, '').toLowerCase();
  }
  function scan(text) {
    var out = [], m;
    WORD.lastIndex = 0;
    while ((m = WORD.exec(text))) out.push({ w: norm(m[0]), s: m.index, e: m.index + m[0].length });
    return out;
  }
  function words(text) { return scan(text).map(function (t) { return t.w; }); }
  // Too common, or too short a number, to be worth its size in the transcript index.
  function common(w) { return STOP[w] === 1 || w.length < 2 || /^\d{1,3}$/.test(w); }

  // Edit distance with swaps, up to max. With prefix, the distance to the
  // closest beginning of b, for a word still being typed.
  function distance(a, b, max, prefix) {
    if (a.length - b.length > max || (!prefix && b.length - a.length > max)) return max + 1;
    var before, row = [], prev = [], i, j;
    for (j = 0; j <= b.length; j++) prev[j] = j;
    for (i = 1; i <= a.length; i++) {
      row = [i];
      var low = i;
      for (j = 1; j <= b.length; j++) {
        row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j], before[j - 2] + 1);
        if (row[j] < low) low = row[j];
      }
      if (low > max) return max + 1;
      before = prev; prev = row;
    }
    return prefix ? Math.min.apply(null, row) : row[b.length];
  }

  /* ---------- Scripture references ---------- */
  // key: the names people write. The first is the full name.
  var BOOKS = {};
  ('gen:genesis gn|ex:exodus exod|lev:leviticus lv|num:numbers nm|deut:deuteronomy dt|josh:joshua|judg:judges jdg|' +
    'ruth:ruth|#sam:samuel sa|#kgs:kings ki kin|#chr:chronicles chron ch|ezra:ezra|neh:nehemiah|esth:esther est|job:job|' +
    'ps:psalms psalm psa pss|prov:proverbs prv pr|eccl:ecclesiastes ecc|song:song_of_solomon song_of_songs sos|' +
    'isa:isaiah|jer:jeremiah|lam:lamentations|ezek:ezekiel ezk|dan:daniel dn|hos:hosea|joel:joel|amos:amos|' +
    'obad:obadiah|jonah:jonah jon|mic:micah|nah:nahum|hab:habakkuk|zeph:zephaniah|hag:haggai|zech:zechariah zec|' +
    'mal:malachi|matt:matthew mt|mark:mark mk|luke:luke lk|john:john jn|acts:acts|rom:romans rm|#cor:corinthians co|' +
    'gal:galatians|eph:ephesians|phil:philippians php|col:colossians|#thess:thessalonians thes th|#tim:timothy ti|' +
    'titus:titus|phlm:philemon phm|heb:hebrews|jas:james jm|#pet:peter pe pt|#john:john jn|jude:jude|rev:revelation revelations')
    .split('|').forEach(function (row) {
      var key = row.split(':')[0], names = row.split(':')[1].split(' ');
      if (names.indexOf(key.replace('#', '')) < 0) names.push(key.replace('#', ''));
      names.forEach(function (n) { BOOKS[(key[0] === '#' ? '#' : '') + n.replace(/_/g, ' ')] = key; });
    });
  var ORDINAL = { 1: 1, '1st': 1, first: 1, i: 1, 2: 2, '2nd': 2, second: 2, ii: 2, 3: 3, '3rd': 3, third: 3, iii: 3 };
  function names(numbered) {
    return Object.keys(BOOKS).filter(function (n) { return (n[0] === '#') === numbered; })
      .map(function (n) { return n.replace('#', ''); })
      .sort(function (a, b) { return b.length - a.length; }).join('|');
  }
  var BOOK = '\\b(?:(1|2|3|1st|2nd|3rd|first|second|third|i|ii|iii)\\s+(' + names(true) + ')|(' + names(false) + '))\\b\\.?';
  // "1 Timothy 2:11–12", "1 Timothy 1, 12-17", "Romans 8 verse 28", "1 Timothy 2:11–3:1"
  var PLACE = '(?:\\s*,?\\s*(?:chapter\\s+)?(\\d{1,3})(?:SEP(\\d{1,3})(?!\\s+(?:' + names(true) + ')\\b)(?:\\s*(?:[-–—]|to|through)\\s*(?:(\\d{1,3}):)?(\\d{1,3}))?)?)?(?![\\d])';
  var REF = new RegExp(BOOK + PLACE.replace('SEP', '(?:\\s*:\\s*|\\.|\\s*,?\\s*(?:verses?|vv?\\.?)\\s*|,\\s*)'), 'gi');
  // Slugs and typed queries also leave the colon out: "1 timothy 1 12 17".
  var REF_LOOSE = new RegExp(BOOK + PLACE.replace('SEP', '(?:\\s*:\\s*|\\.|\\s*,?\\s*(?:verses?|vv?\\.?)\\s*|,\\s*|\\s+)')
    .replace('[-–—]|to|through', '[-–—]|to|through|(?=\\d)'), 'gi');

  // [{ book, ch, from, to, ch2, s, e }] A book with no chapter counts only when
  // it is numbered: "John" and "Mark" are people too.
  function refs(text, loose) {
    var re = loose ? REF_LOOSE : REF, out = [], m;
    re.lastIndex = 0;
    while ((m = re.exec(text))) {
      var ch = +m[4] || 0;
      if (!ch && (!m[1] || /^i+$/i.test(m[1]))) continue;
      var n = m[1] ? ORDINAL[m[1].toLowerCase()] : '', book = m[1] ? BOOKS['#' + m[2].toLowerCase()].replace('#', n) : BOOKS[m[3].toLowerCase()];
      if (n === 3 && book !== '3john') continue;
      var from = +m[5] || 0, to = +m[7] || from, ch2 = +m[6] || 0;
      if (ch2 <= ch) ch2 = 0;
      if (!ch2 && to < from) to = from;
      out.push({ book: book, ch: ch, from: from, to: to, ch2: ch2, s: m.index, e: m.index + m[0].replace(/[\s,.]+$/, '').length });
    }
    return out;
  }
  // How well a reference in the content answers the one asked for, 0 to 1.
  function refQuality(q, r) {
    if (q.book !== r.book) return 0;
    if (!q.ch) return r.ch ? 0.9 : 1;
    if (!r.ch) return 0;
    if (r.ch2 && q.ch > r.ch && q.ch < r.ch2) return 0.9;
    if (r.ch2 && q.ch === r.ch2) return !q.from || q.from <= r.to ? 0.95 : 0;
    if (q.ch !== r.ch) return 0;
    if (!q.from) return 1;
    if (!r.from) return 0.4;
    var end = r.ch2 ? 200 : r.to;
    return q.from <= end && (q.to || q.from) >= r.from ? (q.from === r.from ? 1 : 0.9) : 0;
  }
  // The keys a reference is filed under in the transcript index.
  function refKeys(r) {
    var out = [r.book];
    if (r.ch) out.push(r.book + '.' + r.ch);
    if (r.ch2) out.push(r.book + '.' + r.ch2);
    if (r.from && !r.ch2) for (var v = r.from; v <= Math.min(r.to, r.from + 40); v++) out.push(r.book + '.' + r.ch + '.' + v);
    return out;
  }

  /* ---------- transcript index: files and keys ---------- */
  // Paragraphs are numbered through all sermons in record order. A shard maps
  // each word to its paragraphs, as base-36 gaps: "1c,4,2f".
  function shardOf(word) { var c = word[0]; return c >= 'a' && c <= 'z' ? c : '0'; }
  var REF_SHARD = 'refs';
  function paraKeys(text) {
    var out = {}, seen = {};
    words(text).forEach(function (w) { if (!common(w) && !seen[w]) { seen[w] = 1; (out[shardOf(w)] = out[shardOf(w)] || []).push(w); } });
    refs(text).forEach(function (r) {
      refKeys(r).forEach(function (k) { if (!seen['ref ' + k]) { seen['ref ' + k] = 1; (out[REF_SHARD] = out[REF_SHARD] || []).push(k); } });
    });
    return out;
  }
  function pack(ids) {
    var last = 0;
    return ids.map(function (id) { var gap = id - last; last = id; return gap.toString(36); }).join(',');
  }
  function unpack(s) {
    var at = 0;
    return s.split(',').map(function (gap) { return (at += parseInt(gap, 36)); });
  }

  /* ---------- reading a page ---------- */
  var SKIP = 'script,style,noscript,template,svg,nav,footer,form,button,h1,.announcement-bar,.breadcrumb,.faq_item,.leadership_list,' +
    '.w-condition-invisible,.w-dyn-empty,.display-none,.pager_component,[aria-hidden="true"],[vci-modal="dialog"],[vci-modal="drawer"]';
  var INLINE = /^(a|abbr|b|cite|code|em|i|mark|q|s|small|span|strong|sub|sup|u)$/i;

  function decode(s) {
    return String(s || '').replace(/&(?:#(\d+)|#x([\da-f]+)|(amp|lt|gt|quot|apos|nbsp));/gi, function (m, dec, hex, name) {
      return name ? { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }[name.toLowerCase()] : String.fromCodePoint(dec ? +dec : parseInt(hex, 16));
    });
  }
  function tidy(s) { return (s || '').replace(/[\u200b-\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim(); }
  function textOf(el) { return el ? tidy(el.textContent) : ''; }
  function attr(el, name) { return (el && el.getAttribute(name)) || ''; }

  // [[heading, anchor id, text]]: the page's own copy, split at its headings, so
  // a match deep in a long page can link to its section.
  function sections(main) {
    var out = [['', '', '']], used = {};
    (function walk(node) {
      for (var c = node.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) { out[out.length - 1][2] += c.data; continue; }
        if (c.nodeType !== 1 || c.matches(SKIP)) continue;
        // Lists of sermons and resources: those pages speak for themselves.
        if (c.matches('.w-dyn-list') && c.querySelector('a[href^="/media/"],a[href^="/resource/"]')) continue;
        if (/^h[2-4]$/i.test(c.tagName)) {
          var host = c.closest('[id]:not([id^="w-node"])'), id = host && main.contains(host) ? host.id : '';
          out.push([textOf(c), used[id] ? '' : id, '']);
          used[id] = 1;
          continue;
        }
        if (INLINE.test(c.tagName)) { walk(c); continue; }
        out[out.length - 1][2] += ' ';
        walk(c);
        out[out.length - 1][2] += ' ';
      }
    })(main);
    return out.map(function (x) { return [x[0], x[1], tidy(x[2])]; }).filter(function (x) { return x[0] || x[2]; });
  }

  function plain(el) { return el ? sections(el).map(function (s) { return (s[0] + ' ' + s[2]).trim(); }).join(' ') : ''; }

  function isoDate(text) {
    var m = /([A-Z][a-z]{2})[a-z]*\.? (\d{1,2}), (\d{4})/.exec(text || '');
    var month = m && 'JanFebMarAprMayJunJulAugSepOctNovDec'.indexOf(m[1]) / 3 + 1;
    return month >= 1 ? m[3] + '-' + ('0' + month).slice(-2) + '-' + ('0' + m[2]).slice(-2) : '';
  }

  // Never searchable, whatever the sitemap says. (So is any noindex page.)
  var PRIVATE = /^\/(search-staging|home-staging|page-not-found|test)$/;

  // sitemap.xml → { path: lastmod }
  function readSitemap(xml) {
    var out = {}, m, re = /<loc>\s*([^<]+?)\s*<\/loc>\s*(?:<lastmod>\s*([^<]*?)\s*<\/lastmod>)?/g;
    while ((m = re.exec(xml))) {
      var path = decode(m[1]).replace(/^https?:\/\/[^/]+/, '').replace(/\/$/, '') || '/';
      if (path[0] === '/' && !PRIVATE.test(path)) out[path] = m[2] || '';
    }
    return out;
  }

  // One page → { items, paras }: its records, and its transcript as
  // [[seconds, text]] if it has one.
  function extract(doc, path) {
    if (/noindex|none/i.test(attr(doc.querySelector('meta[name="robots" i]'), 'content'))) return { items: [], paras: null };
    var item = { type: 'page', title: '', url: path }, items = [item], paras = null;
    var wrap = doc.querySelector('.page-wrapper') || doc.body;
    var all = function (sel, el) { return Array.prototype.slice.call((el || doc).querySelectorAll(sel)); };
    var byline = function (sel) { return all(sel + ' .contributor_content').map(function (c) { return textOf(c.firstElementChild); }).filter(Boolean).join(', '); };
    item.title = textOf(doc.querySelector('title')).split(' | ')[0] || textOf(doc.querySelector('h1'));

    if (path.indexOf('/media/') === 0) {
      var ld = {};
      all('script[type="application/ld+json"]').forEach(function (s) {
        try {
          [].concat(JSON.parse(s.textContent)['@graph'] || []).forEach(function (n) { if (n['@type'] === 'VideoObject') ld = n; });
        } catch (e) { /* not ours */ }
      });
      item.type = /exhort/i.test(ld.genre) ? 'exhortation' : /conference/i.test(ld.genre) ? 'conference' : 'sermon';
      item.title = tidy(decode(ld.name)) || item.title;
      item.speaker = byline('.media-byline') || tidy(decode(ld.contributor && ld.contributor.name));
      item.date = /^\d{4}-\d\d-\d\d/.test(ld.uploadDate) ? ld.uploadDate.slice(0, 10) : '';
      item.series = tidy(decode(ld.isPartOf && ld.isPartOf.name));
      item.image = decode(ld.thumbnailUrl);
      paras = all('[data-transcript="true"] a[href^="#t="]').map(function (a) {
        var row = a.closest('p,li') || a.parentNode;
        return [parseFloat(attr(a, 'href').slice(3)), tidy(row.textContent.replace(a.textContent, ''))];
      }).filter(function (p) { return p[0] >= 0 && p[1]; });
      if (!paras.length) paras = null;
    } else if (path.indexOf('/resource/') === 0) {
      item.type = 'resource';
      item.speaker = byline('.contributor_list');
      item.date = isoDate(textOf(wrap.querySelector('.journal_header .media-meta')));
      item.image = attr(wrap.querySelector('.journal_image'), 'src');
      item.body = sections(wrap.querySelector('.rich-text') || wrap);
    } else {
      item.body = sections(doc.querySelector('main') || wrap);
      all('[vci-modal-param="bio"][vci-modal-key]').forEach(function (m) {
        var name = textOf(m.querySelector('[vci-modal="title"]'));
        if (name) items.push({
          type: 'person', title: name, url: path + '?bio=' + attr(m, 'vci-modal-key'), role: textOf(m.querySelector('.modal_header p')),
          image: attr(m.querySelector('img'), 'src'), body: [['', '', plain(m.querySelector('.rich-text'))]]
        });
      });
      all('.faq_item').forEach(function (f) {
        var question = textOf(f.querySelector('.faq_question'));
        if (question) item.body.push([question, '', plain(f.querySelector('.faq_answer-text'))]);
      });
    }
    items.forEach(function (it) { for (var k in it) if (it[k] === '' || (Array.isArray(it[k]) && !it[k].length)) delete it[k]; });
    return { items: items, paras: paras };
  }

  /* ---------- the query ---------- */
  // { terms: [{ w, last } | { ref } ], phrases: [[word]], loose: [word] }
  function parse(q) {
    var terms = [], phrases = [], extra = [], typing = !/[\s"”]$/.test(q);
    var add = function (t) { if (!terms.some(function (x) { return x.w && x.w === t.w; })) terms.push(t); };
    q = q.replace(/["“”]([^"“”]+)["“”]/g, function (m, inside) {
      var ws = words(inside);
      if (ws.length) phrases.push(ws);
      var rare = ws.filter(function (w) { return !common(w); });
      (rare.length ? rare : ws).forEach(function (w) { add({ w: w, exact: 1 }); });
      return ' ';
    }).replace(/["“”]/g, ' ');

    // Books as people type them: "1 tim", "1 co", "first tomothy 1", "roman 8".
    q = q.replace(/\b(1|2|3|1st|2nd|3rd|first|second|third)\s+([a-z]{2,})\b\.?(?=(\s*\d)?)/gi, function (m, a, b, digit) {
      var full = closestBook(b, true, digit);
      return full ? a + ' ' + full : m;
    }).replace(/\b([a-z]{3,})\b\.?(?=\s*\d)/gi, function (m, b) { return closestBook(b, false, 1) || m; });
    refs(q, true).reverse().forEach(function (r) {
      terms.push({ ref: r });
      q = q.slice(0, r.s) + ' ' + q.slice(r.e);
    });

    var ws = words(q);
    ws.forEach(function (w, i) {
      var last = typing && i === ws.length - 1;
      if (common(w)) extra.push(w); else add({ w: w, last: last });
    });
    // Nothing but common words ("who is he"): then they are the query.
    if (!terms.length && !phrases.length) extra.splice(0).forEach(function (w, i, all) { add({ w: w, last: typing && i === all.length - 1, weak: 1 }); });
    return { terms: terms, phrases: phrases, extra: extra, text: words(q).join(' ') };
  }
  function closestBook(word, numbered, sure) {
    word = word.toLowerCase();
    var pre = numbered ? '#' : '', full = [];
    if (BOOKS[pre + word]) return word;
    Object.keys(BOOKS).forEach(function (n) {
      if ((n[0] === '#') === numbered && n.length > 4 && n.indexOf(' ') < 0) full.push(n.slice(pre.length));
    });
    var begins = full.filter(function (n) { return n.indexOf(word) === 0; });
    if (begins.length) return begins[0];
    if (!sure && !numbered || word.length < 5) return '';
    return full.filter(function (n) { return distance(word, n, 1) <= 1; })[0] || '';
  }

  // How well a word in the content answers a word in the query, 0 to 1.
  function quality(t, w, typos) {
    if (w === t.w) return 1;
    if (t.exact) return 0;
    if (t.w.length > 2 && w.length > 2 && (w === t.w + 's' || w === t.w + 'es' || t.w === w + 's' || t.w === w + 'es')) return 0.95;
    if (t.last && !t.weak && w.indexOf(t.w) === 0) return 0.85;
    if (!typos || t.w.length < 4 || w.length < 3 || /\d/.test(t.w)) return 0;
    var max = t.w.length < 7 ? 1 : 2;
    if (t.w.length < 5 && w[0] !== t.w[0]) return 0;
    var d = distance(t.w, w, max, t.last);
    return d > max ? 0 : d === 1 ? 0.6 : 0.4;
  }

  /* ---------- the index ---------- */
  var WEIGHT = { title: 100, second: 40, head: 20, body: 8, said: 3 };
  var TYPES = ['sermon', 'exhortation', 'conference', 'resource', 'page', 'person'];

  // get(path) → Promise of the parsed file.
  function Index(records, get) {
    this.get = get;
    this.items = [];
    this.vocab = new Map();   // word → Map(item → weight)
    this.owner = [];          // paragraph → item
    this.shards = {};
    this.live = {};           // the same shape as a shard, for pages read in the browser
    this.texts = new Map();
    this.failures = 0;
    this.onfail = null;       // told 'shard' or 'text' when a file cannot be had
    var self = this;
    records.items.forEach(function (it) { self.add(Object.assign({}, it)); });
  }
  Index.prototype.add = function (it, paras) {
    var self = this;
    if (it.faq) return; // an older index lists questions as pages
    it.path = it.url.replace(/[?#].*$/, '');
    it.refs = [];
    var put = function (text, weight) {
      if (!text) return;
      words(text).forEach(function (w) {
        var m = self.vocab.get(w);
        if (!m) self.vocab.set(w, (m = new Map()));
        if (!(m.get(it) >= weight)) m.set(it, weight);
      });
      refs(text).forEach(function (r) { it.refs.push([r, Math.min(weight, WEIGHT.second)]); });
    };
    put(it.title, WEIGHT.title);
    put(it.speaker, WEIGHT.second); put(it.series, WEIGHT.second); put(it.role, WEIGHT.second);
    (it.body || []).forEach(function (s) { put(s[0], WEIGHT.head); put(s[2], WEIGHT.body); });
    // Sermon slugs carry the passage: /media/andy-naselli-hail-to-the-king-1-timothy-1-12-17
    refs(it.path.replace(/^.*\//, '').replace(/-/g, ' '), true).forEach(function (r) { it.refs.push([r, WEIGHT.second]); });
    it.first = this.owner.length;
    var n = paras ? paras.length : it.paras || 0;
    for (var i = 0; i < n; i++) this.owner.push(it);
    if (paras) {
      it.paras = n;
      this.texts.set(it, Promise.resolve(paras));
      paras.forEach(function (p, i) {
        var keys = paraKeys(p[1]);
        for (var shard in keys) {
          var into = self.live[shard] = self.live[shard] || new Map();
          keys[shard].forEach(function (k) { if (!into.has(k)) into.set(k, []); into.get(k).push(it.first + i); });
        }
      });
    }
    this.items.push(it);
  };
  Index.prototype.remove = function (path) {
    this.items = this.items.filter(function (it) { if (it.path !== path) return true; it.gone = true; return false; });
  };
  Index.prototype.latest = function (filter) {
    return this.items.filter(function (it) { return it.type === filter; }).sort(newest);
  };
  function newest(a, b) { return (b.date || '') < (a.date || '') ? -1 : (b.date || '') > (a.date || '') ? 1 : 0; }

  Index.prototype.text = function (it) {
    var self = this;
    if (!this.texts.has(it)) {
      this.texts.set(it, this.get('sermons/' + it.path.replace(/^\/media\//, '') + '.json').catch(function () {
        self.texts.delete(it);
        self.failed('text');
        return [];
      }));
    }
    return this.texts.get(it);
  };
  Index.prototype.shard = function (key) {
    var self = this;
    if (!this.shards[key]) {
      this.shards[key] = this.get('terms/' + key + '.json').catch(function () {
        delete self.shards[key];
        self.failed('shard');
        return {};
      });
    }
    return this.shards[key];
  };

  Index.prototype.failed = function (what) { this.failures++; if (this.onfail) this.onfail(what); };

  // Which paragraphs answer a term: Map(paragraph → quality).
  function heard(term, shard, live, typos) {
    var out = new Map();
    var put = function (ids, q) { ids.forEach(function (id) { if (!(out.get(id) >= q)) out.set(id, q); }); };
    if (term.ref) {
      var r = term.ref, key = r.book + (r.ch ? '.' + r.ch : '') + (r.from ? '.' + r.from : '');
      if (shard[key]) put(unpack(shard[key]), 1);
      if (live && live.has(key)) put(live.get(key), 1);
      return out;
    }
    for (var w in shard) { var q = quality(term, w, typos); if (q) put(unpack(shard[w]), q); }
    if (live) live.forEach(function (ids, w) { var q = quality(term, w, typos); if (q) put(ids, q); });
    return out;
  }
  // A lone letter or two would load a shard for every word that starts with it.
  function spoken(term) { return !!term.ref || (!term.weak && term.w.length > 2) || !!term.exact; }

  // Everything that answers the query, best first: [{ item, score, need, paras }].
  // need: the terms only the transcript answers. paras: where, best first.
  // Without transcripts it is synchronous-fast and covers the records alone.
  Index.prototype.search = async function (q, opts) {
    opts = opts || {};
    var self = this, parsed = parse(q), terms = parsed.terms, shards = [], failures = this.failures;
    if (opts.transcripts !== false) {
      shards = await Promise.all(terms.map(function (t) {
        return spoken(t) ? self.shard(t.ref ? REF_SHARD : shardOf(t.w)) : null;
      }));
    }
    var said = [], known = [];
    terms.forEach(function (t, i) {
      var live = self.live[t.ref ? REF_SHARD : shardOf(t.w)];
      var collect = function (typos) {
        said[i] = shards[i] ? heard(t, shards[i], live, typos) : new Map();
        known[i] = self.known(t, typos);
      };
      collect(false);
      if (t.ref || t.exact) return;
      // Misspellings count only when the word as typed is (nearly) unknown, so
      // "grave" does not bring up every "Grace".
      var found = new Set(known[i].keys());
      said[i].forEach(function (_, p) { found.add(self.owner[p]); });
      t.typos = found.size < 3;
      if (t.typos && opts.transcripts !== false) collect(true);
    });

    var hits = [], relaxed = false, exact = parsed.phrases.length > 0, use = terms.map(function (_, i) { return i; });
    var attempt = function (loose) { hits = self.match(parsed, use, known, said, loose, opts.filter); return hits.length; };
    attempt(false);
    // Nothing: words anywhere in the same sermon, then without the last words.
    while (!hits.length && !exact && use.length && opts.transcripts !== false) {
      if (use.length > 1 && attempt(true)) break;
      relaxed = true;
      // A verse nobody mentions: try its chapter before giving up on it.
      var verse = use.filter(function (i) { return terms[i].ref && terms[i].ref.from; })[0];
      if (verse >= 0) {
        terms[verse].ref.from = terms[verse].ref.to = 0;
        known[verse] = this.known(terms[verse]);
        said[verse] = heard(terms[verse], shards[verse] || {}, this.live[REF_SHARD]);
      } else use = use.slice(0, -1);
      if (use.length) attempt(false);
    }
    var capped = false;
    if (exact && opts.transcripts !== false) {
      // Checked against the text itself, a sermon file each: in batches, until
      // there are enough to show or it has cost too much.
      var kept = [], from = 0, enough = opts.filter ? 24 : 9;
      while (from < hits.length && from < 80 && kept.length < enough) {
        kept = kept.concat((await Promise.all(hits.slice(from, from += 20).map(function (h) { return self.phrase(h, parsed.phrases); }))).filter(Boolean));
      }
      capped = from < hits.length;
      hits = kept;
    } else if (exact) {
      hits = hits.filter(function (h) { return !h.need.length && inRecord(h.item, parsed.phrases); });
    } else if (opts.transcripts !== false) {
      await self.closest(hits, parsed);
    }
    return { hits: hits.sort(order), parsed: parsed, relaxed: relaxed && hits.length > 0, capped: capped, failed: this.failures > failures };
  };
  function order(a, b) { return b.score - a.score || newest(a.item, b.item); }

  // Which records answer a term: Map(item → weight × quality).
  Index.prototype.known = function (t, typos) {
    var out = new Map();
    var put = function (it, score) { if (!it.gone && !(out.get(it) >= score)) out.set(it, score); };
    if (t.ref) {
      this.items.forEach(function (it) { it.refs.forEach(function (r) { var q = refQuality(t.ref, r[0]); if (q) put(it, r[1] * q); }); });
    } else {
      this.vocab.forEach(function (items, w) {
        var q = quality(t, w, typos);
        if (q) items.forEach(function (weight, it) { put(it, weight * q); });
      });
    }
    return out;
  };

  Index.prototype.match = function (parsed, use, known, said, loose, filter) {
    var self = this, spots = new Map(), hits = [];
    if (!use.length) return hits;
    use.forEach(function (i) {
      said[i].forEach(function (q, p) {
        var it = self.owner[p];
        if (it.gone) return;
        if (!spots.has(it)) spots.set(it, new Map());
        var at = spots.get(it);
        if (!at.has(p)) at.set(p, {});
        at.get(p)[i] = q;
      });
    });
    this.items.forEach(function (it) {
      if (filter && it.type !== filter) return;
      var need = [], score = 0, paras = [];
      use.forEach(function (i) { if (known[i].has(it)) score += known[i].get(it); else need.push(i); });
      if (need.length) {
        var at = spots.get(it), best = 0, seen = {};
        if (!at) return;
        at.forEach(function (got, p) {
          var n = 0, sum = 0;
          need.forEach(function (i) {
            // A quoted phrase may run over the end of a paragraph.
            var q = got[i] || (parsed.phrases.length && at.has(p + 1) && at.get(p + 1)[i]);
            if (q) { n++; sum += q; seen[i] = 1; }
          });
          if (n && (n === need.length || loose)) paras.push([p - it.first, n, sum]);
          if (n) best = Math.max(best, sum);
        });
        if (!paras.length || Object.keys(seen).length < need.length) return;
        paras.sort(function (a, b) { return b[1] - a[1] || b[2] - a[2] || a[0] - b[0]; });
        score += WEIGHT.said * best + Math.floor(Math.log2(paras.length)) / 2;
      }
      var title = ' ' + words(it.title).join(' ') + ' ';
      parsed.extra.forEach(function (w) { if (title.indexOf(' ' + w + ' ') >= 0) score += 5; });
      if (parsed.text && title.indexOf(' ' + parsed.text) >= 0) score += title.indexOf(' ' + parsed.text) === 0 ? 60 : 40;
      hits.push({ item: it, score: score, need: need, paras: paras.map(function (p) { return p[0]; }) });
    });
    return hits.sort(order);
  };

  function hasPhrase(tokens, phrase) {
    for (var i = 0; i + phrase.length <= tokens.length; i++) {
      for (var j = 0; j < phrase.length && tokens[i + j] === phrase[j]; j++);
      if (j === phrase.length) return i;
    }
    return -1;
  }
  function fields(it) {
    var out = [it.title, it.speaker, it.series, it.role];
    (it.body || []).forEach(function (s) { out.push(s[0], s[2]); });
    return out.filter(Boolean);
  }
  function inRecord(it, phrases) {
    var all = fields(it).map(words);
    return phrases.every(function (p) { return all.some(function (f) { return hasPhrase(f, p) >= 0; }); });
  }
  // Keeps a hit only if it really says each phrase, word for word.
  Index.prototype.phrase = async function (hit, phrases) {
    if (inRecord(hit.item, phrases)) { hit.need = []; return hit; }
    if (!hit.item.paras) return null;
    var paras = await this.text(hit.item), all = [], from = [];
    paras.forEach(function (p, i) { words(p[1]).forEach(function (w) { all.push(w); from.push(i); }); });
    var at = -1;
    var ok = phrases.every(function (p) {
      var i = hasPhrase(all, p);
      if (i >= 0) at = from[i];
      return i >= 0 || inRecord(hit.item, [p]);
    });
    if (!ok) return null;
    if (at >= 0) { hit.paras = [at]; hit.need = hit.need.length ? hit.need : [0]; }
    return hit;
  };
  // Among the best transcript hits, put the ones that say the words together
  // first, at the paragraph where they do.
  Index.prototype.closest = async function (hits, parsed) {
    var self = this;
    await Promise.all(hits.filter(function (h) { return h.need.length > 1; }).slice(0, 8).map(async function (h) {
      var paras = await self.text(h.item), best = 0;
      h.paras.slice(0, 40).forEach(function (n) {
        if (!paras[n]) return;
        var tokens = scan(paras[n][1]), last = {}, tight = Infinity;
        tokens.forEach(function (tok, at) {
          h.need.forEach(function (i) { if (parsed.terms[i].w && quality(parsed.terms[i], tok.w, parsed.terms[i].typos)) last[i] = at; });
          var spots = Object.keys(last);
          if (spots.length === h.need.length) tight = Math.min(tight, at - Math.min.apply(null, spots.map(function (i) { return last[i]; })));
        });
        var close = (' ' + tokens.map(function (t) { return t.w; }).join(' ')).indexOf(' ' + parsed.text) >= 0 ? 4 : tight < h.need.length + 2 ? 2 : tight < 12 ? 1 : 0;
        if (close > best) { best = close; h.paras = [n].concat(h.paras.filter(function (x) { return x !== n; })); }
      });
      h.score += best;
    }));
  };

  /* ---------- highlights and snippets ---------- */
  // [[start, end]] of what matched in a text.
  function marks(text, parsed) {
    var out = [], tokens = scan(text);
    parsed.terms.forEach(function (t) {
      if (t.ref) refs(text).forEach(function (r) { if (refQuality(t.ref, r)) out.push([r.s, r.e]); });
    });
    parsed.phrases.forEach(function (p) {
      var i = hasPhrase(tokens.map(function (t) { return t.w; }), p);
      if (i >= 0) out.push([tokens[i].s, tokens[i + p.length - 1].e]);
    });
    tokens.forEach(function (tok) {
      parsed.terms.forEach(function (t) {
        if (!t.w || (t.exact && parsed.phrases.length)) return;
        var q = quality(t, tok.w, t.typos);
        if (!q) return;
        // While a word is being typed, mark the part typed so far.
        var part = q === 0.85 && tok.e - tok.s === tok.w.length;
        out.push([tok.s, part ? tok.s + t.w.length : tok.e]);
      });
    });
    out.sort(function (a, b) { return a[0] - b[0] || b[1] - a[1]; });
    return out.filter(function (m, i) { return !i || m[0] >= Math.max.apply(null, out.slice(0, i).map(function (x) { return x[1]; })); });
  }
  // Text → [[text, matched]], cut to about size characters around the densest matches.
  function parts(text, parsed, size) {
    var ms = marks(text, parsed), from = 0, to = text.length, at = ms.length ? ms[0][0] : 0;
    if (size && text.length > size) {
      var best = -1;
      ms.forEach(function (m) {
        var n = 0;
        ms.forEach(function (o) { if (o[0] >= m[0] && o[1] <= m[0] + size * 0.7) n += o[1] - o[0]; });
        if (n > best) { best = n; at = m[0]; }
      });
      from = Math.max(0, at - Math.round(size * 0.25));
      // Start at the sentence if it begins nearby, else at a word.
      var lead = text.slice(from, at), stop = lead.search(/[.!?]["'”’]?\s+\S/);
      if (from) from += stop >= 0 ? stop + lead.slice(stop).search(/\s\S/) + 1 : lead.indexOf(' ') + 1;
      to = Math.min(text.length, from + size);
      if (to < text.length) to = Math.max(text.lastIndexOf(' ', to), at + 1);
    }
    var out = [], pos = from;
    if (from) out.push(['…', false]);
    ms.forEach(function (m) {
      if (m[0] < pos || m[1] > to) return;
      if (m[0] > pos) out.push([text.slice(pos, m[0]), false]);
      out.push([text.slice(m[0], m[1]), true]);
      pos = m[1];
    });
    if (pos < to) out.push([text.slice(pos, to), false]);
    if (to < text.length) out.push(['…', false]);
    return { parts: out, at: at, matched: ms.length > 0 };
  }

  var SNIPPET = 150;
  // What to show under a result, and where it links: { parts, url, seconds }.
  Index.prototype.snippet = async function (hit, parsed) {
    var it = hit.item, res;
    if (hit.need.length && it.paras) {
      var paras = await this.text(it), n = hit.paras[0], p = paras[n];
      if (!p) return { url: it.url };
      res = parts(p[1], parsed, SNIPPET);
      // A paragraph runs for most of a minute. Aim for the sentence, on the
      // same estimate the transcript itself uses: time spread evenly by length.
      var start = p[1].slice(0, res.at).search(/[^.!?]*$/), end = paras[n + 1] ? paras[n + 1][0] : p[0] + p[1].length / 14;
      var t = Math.floor(p[0] + (end - p[0]) * Math.max(0, start) / p[1].length);
      return { parts: res.parts, url: it.url + '#t=' + Math.max(t, Math.ceil(p[0])), seconds: t };
    }
    if (!it.body || (marks(it.title, parsed).length && hit.score >= WEIGHT.title)) return { url: it.url };
    var best = null;
    it.body.forEach(function (s) {
      [s[2], s[0]].forEach(function (text, isHead) {
        var ms = text ? marks(text, parsed) : [], n = new Set(ms.map(function (m) { return norm(text.slice(m[0], m[1])); })).size + (isHead ? 0.5 : 0);
        if (ms.length && (!best || n > best.n)) best = { n: n, text: isHead && s[2] ? text + (/[.?!:]$/.test(text) ? ' ' : '. ') + s[2] : text, id: s[1] };
      });
    });
    if (!best) return { url: it.url };
    return { parts: parts(best.text, parsed, SNIPPET).parts, url: it.url + (best.id ? '#' + best.id : '') };
  };

  var core = {
    Index: Index, TYPES: TYPES, REF_SHARD: REF_SHARD, words: words, refs: refs, parse: parse, distance: distance,
    paraKeys: paraKeys, pack: pack, extract: extract, readSitemap: readSitemap, parts: parts
  };
  root.ctkSearch = core;
  if (typeof document === 'undefined') return;

  /* ==================== the browser half ==================== */
  var w = window, d = document;
  var REPO = 'volentecreative/christtheking', BRANCH = 'search-index';
  var KEY = 'search', PER_GROUP = 3, PAGE = 12, WAIT = 150, SETTLE = 1200, HEAL_MAX = 12, STORE = 'ctk-search:pages';
  var HOST = '[vci-modal-key="' + KEY + '"]:is([vci-modal="dialog"],[vci-modal="drawer"])';
  var RESULT = '[vci-search="results"] [vci-search-template="result"]';
  var LABELS = { sermon: 'Sermons', exhortation: 'Exhortations', conference: 'Conference sessions', resource: 'Resources', page: 'Pages', person: 'People' };
  var override = d.currentScript && d.currentScript.getAttribute('data-index');

  /* ---------- loading ---------- */
  function json(url, opts) {
    return fetch(url, opts).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }
  // jsDelivr, or GitHub itself if jsDelivr fails or has not answered in 4 seconds.
  // live: GitHub first. It has a push within 5 minutes; jsDelivr can take 12 hours.
  function either(ref, path, opts, live) {
    return new Promise(function (resolve, reject) {
      var failed = 0, backup = 0;
      var urls = ['https://cdn.jsdelivr.net/gh/' + REPO + '@' + ref + '/' + path, 'https://raw.githubusercontent.com/' + REPO + '/' + ref + '/' + path];
      if (live) urls.reverse();
      function second() {
        if (backup++) return;
        json(urls[1], opts).then(resolve, fail);
      }
      function fail(e) { if (++failed === 2) reject(e); else second(); }
      var timer = setTimeout(second, 4000);
      json(urls[0], opts).then(resolve, fail).then(function () { clearTimeout(timer); });
    });
  }
  var index = null, loading = null, thumbs = '';
  function load() {
    if (loading) return loading;
    var stage = 'manifest';
    if (override) thumbs = override.replace(/\/?$/, '/') + 'thumbs/';
    var get = override ? Promise.resolve(function (path) { return json(override.replace(/\/?$/, '/') + path); })
      // "no-cache" makes the browser ask again instead of using its own copy.
      : either(BRANCH, 'manifest.json', { cache: 'no-cache' }, true).then(function (m) {
        if (!/^[0-9a-f]{40}$/.test(m.commit)) throw new Error('bad manifest');
        thumbs = 'https://cdn.jsdelivr.net/gh/' + REPO + '@' + m.commit + '/thumbs/';
        return function (path) { return either(m.commit, path); };
      });
    loading = get.then(function (g) {
      stage = 'records';
      return g('records.json').then(function (r) {
        index = new Index(r, g);
        index.pages = r.pages;
        index.onfail = function (what) { sendError(what); };
        return index;
      });
    });
    loading.catch(function (e) { e.stage = stage; loading = null; }); // the next open tries again
    return loading;
  }

  /* ---------- freshness ---------- */
  // The index is rebuilt on a schedule that can run late, so check it against
  // the site's own sitemap: read pages that are new or newer than the index
  // right here, and drop the ones that are gone.
  var healed = null;
  function heal() {
    if (healed) return healed;
    var read = function (path) {
      return fetch(path, { cache: 'no-cache', priority: 'low' }).then(function (r) { return r.ok ? r.text() : ''; });
    };
    healed = Promise.all([read('/sitemap.xml'), read('/media').catch(function () { return ''; })]).then(function (got) {
      var site = readSitemap(got[0]), known = Object.keys(index.pages), now = Object.keys(site), changed = false;
      if (now.length < known.length / 2) return false; // missing or broken: trust the index
      // Webflow may serve a sitemap up to 12 hours old after a CMS item is
      // published, so it cannot speak for pages newer than its newest entry...
      var newest = now.reduce(function (max, p) { return site[p] > max ? site[p] : max; }, '');
      known.forEach(function (p) { if (!(p in site) && index.pages[p] <= newest) { index.remove(p); delete index.pages[p]; changed = true; } });
      // ...while the pages that list sermons are fresh at once: look there too.
      [d, new DOMParser().parseFromString(got[1], 'text/html')].forEach(function (doc) {
        doc.querySelectorAll('a[href^="/media/"],a[href^="/resource/"]').forEach(function (a) {
          var p = a.getAttribute('href').replace(/[?#].*$/, '').replace(/\/$/, '');
          if (!(p in site) && !(p in index.pages) && !a.closest(HOST)) site[p] = '';
        });
      });
      now = Object.keys(site);

      var stale = now.filter(function (p) { return !(p in index.pages) || site[p] > index.pages[p]; });
      // New pages first, then the latest changes. The rest wait for the rebuild.
      stale.sort(function (a, b) { return (a in index.pages) - (b in index.pages) || (site[b] > site[a] ? 1 : -1); });
      stale = stale.slice(0, HEAL_MAX);
      if (!stale.length) return changed;
      var kept = {};
      try { kept = JSON.parse(sessionStorage.getItem(STORE)) || {}; } catch (e) { /* storage off */ }
      var apply = function (p, page) {
        index.remove(p);
        page.items.forEach(function (it, i) { index.add(Object.assign({}, it), i ? null : page.paras); });
        index.pages[p] = site[p];
        changed = true;
      };
      var next = function () {
        var p = stale.shift();
        if (!p) return null;
        if (kept[p] && kept[p].mod === site[p]) { apply(p, kept[p]); return next(); }
        return fetch(p, { priority: 'low' }).then(function (r) {
          if (r.status === 404 || r.status === 410) { index.remove(p); changed = true; }
          if (!r.ok || r.redirected) return;
          return r.text().then(function (html) {
            var page = extract(new DOMParser().parseFromString(html, 'text/html'), p);
            apply(p, page);
            kept[p] = { mod: site[p], items: page.items, paras: page.paras };
          });
        }).catch(function () { /* leave this one as it was */ }).then(next);
      };
      return Promise.all([next(), next()]).then(function () {
        try { sessionStorage.setItem(STORE, JSON.stringify(kept)); } catch (e) { /* full */ }
        return changed;
      });
    }).catch(function () { return false; });
    return healed;
  }

  /* ---------- analytics ---------- */
  // GA4 events, through the gtag the site's analytics script defines. It does
  // not define it for visitors who opted out (Global Privacy Control, Do Not
  // Track), so no gtag means nothing is sent. The events: webflow/README.md.
  var showing = null, settle = 0, sent = {}, shortcut = false, hurry = false;
  function send(name, params) {
    try { if (typeof w.gtag === 'function') w.gtag('event', name, params); } catch (e) { /* never break search */ }
  }
  function cleanTerm(q) {
    q = q.trim().replace(/\s+/g, ' ').toLowerCase();
    if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(q) || /\d(?:[\s.()-]*\d){6}/.test(q)) return '(redacted)';
    return q.slice(0, 100);
  }
  function sendError(stage) {
    if (sent['!' + stage]) return;
    sent['!' + stage] = 1;
    send('search_error', { stage: stage });
  }
  // Results are up for a query. It counts as a search once the visitor stops there.
  function settled(q, count) {
    clearTimeout(settle);
    showing = { term: cleanTerm(q), count: count, filter: filter || 'all' };
    if (hurry) sendSearch(); else settle = setTimeout(sendSearch, SETTLE);
  }
  function sendSearch() {
    clearTimeout(settle);
    hurry = false;
    if (!showing || showing.term.length < 2 || showing.count === null) return;
    var id = showing.filter + ' ' + showing.term;
    if (sent[id]) return;
    sent[id] = 1;
    send('search', { search_term: showing.term, results_count: showing.count, search_filter: showing.filter });
    if (!showing.count) send('search_no_results', { search_term: showing.term, search_filter: showing.filter });
  }
  function sendSelect(a) {
    var it = items.get(a);
    if (!it) return;
    sendSearch();
    send('search_select', {
      search_term: showing ? showing.term : '(none)', search_filter: showing ? showing.filter : filter || 'all', result_type: it.type,
      result_title: it.title.slice(0, 100), result_path: it.url.slice(0, 100),
      result_position: Array.prototype.indexOf.call(d.querySelectorAll(HOST + ' ' + RESULT), a) + 1
    });
  }

  /* ---------- drawing ---------- */
  var filter = '', shown = PAGE, turn = 0, timer = 0, active = null, nodes = new Map(), items = new WeakMap();
  function host() { return d.querySelector(HOST); }
  function part(name) { var h = host(); return h && h.querySelector('[vci-search="' + name + '"]'); }
  function isOpen() { return !!(w.vci && w.vci.modal && w.vci.modal.isOpen(KEY)); }
  function toggle(el, on) { if (el) el.hidden = !on; }
  function clone(name) {
    var t = host().querySelector('[vci-search="templates"] [vci-search-template="' + name + '"]');
    return t && t.cloneNode(true);
  }
  function slot(node, name) {
    var sel = '[vci-search-slot="' + name + '"]';
    return node.matches(sel) ? node : node.querySelector(sel);
  }
  // value: text, or [[text, matched]].
  function fill(node, name, value) {
    var el = slot(node, name);
    if (!el) return;
    toggle(el, value && value.length);
    if (!value) return;
    el.replaceChildren.apply(el, (typeof value === 'string' ? [[value]] : value).map(function (p) {
      if (!p[1]) return d.createTextNode(p[0]);
      var m = d.createElement('mark');
      m.className = 'search_mark';
      m.textContent = p[0];
      return m;
    }));
  }
  function clock(s) {
    var h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = ('0' + s % 60).slice(-2);
    return (h ? h + ':' + ('0' + m).slice(-2) : m) + ':' + x;
  }
  function day(iso) {
    return iso && new Date(iso + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }
  // /about/beliefs/member-covenant → "About › Beliefs"
  function folders(it) {
    return it.type !== 'page' ? '' : it.path.split('/').slice(1, -1).map(function (s) {
      return s.replace(/-/g, ' ').replace(/\b[a-z]/g, function (c) { return c.toUpperCase(); });
    }).join(' › ');
  }
  function card(row, parsed) {
    var it = row.item, a = nodes.get(it), show = row.snippet || {};
    if (!a) {
      nodes.set(it, (a = clone('result')));
      items.set(a, it);
      var pic = slot(a, 'image'), img = pic && (pic.matches('img') ? pic : pic.querySelector('img'));
      toggle(pic, it.image);
      if (img) {
        img.classList.toggle('is-square', it.type === 'person');
        img.removeAttribute('srcset');
        img.removeAttribute('sizes');
        if (it.image) {
          img.alt = '';
          // The index's own small copy. The site's is full size, about 110 KB.
          img.onerror = function () { img.onerror = null; img.src = it.image; };
          img.src = it.thumb ? thumbs + it.thumb + '.webp' : it.image;
        } else img.removeAttribute('src');
      }
    }
    var series = it.series && parsed && parts(it.series, parsed).matched;
    a.href = show.url || it.url;
    // A moment in a sermon needs a real page load: the media player's in-place
    // navigation cannot read #t=.
    if (show.seconds >= 0) a.setAttribute('data-player-nav', 'off'); else a.removeAttribute('data-player-nav');
    fill(a, 'title', parsed ? parts(it.title, parsed).parts : it.title);
    fill(a, 'meta', [it.speaker || it.role || folders(it), day(it.date), series && it.series, show.seconds >= 0 && 'at ' + clock(show.seconds)].filter(Boolean).join(' · '));
    fill(a, 'snippet', show.parts);
    return a;
  }
  function group(g, parsed) {
    var node = clone('group');
    fill(node, 'label', g.label);
    var list = slot(node, 'items'), more = slot(node, 'see-all');
    list.replaceChildren.apply(list, g.rows.map(function (r) { return card(r, parsed); }));
    toggle(more, g.more);
    if (more && g.more) {
      (more.querySelector('p') || more).textContent = g.more; // the button component keeps its label in a <p>
      more.setAttribute('data-search-more', g.type);
      if (more.tagName !== 'BUTTON') more.setAttribute('role', 'button');
      if (more.tagName === 'A') more.setAttribute('href', '#');
    }
    return node;
  }
  function draw(groups, parsed) {
    var box = part('results'), focused = box.contains(d.activeElement) ? d.activeElement : null;
    activate(null);
    box.replaceChildren.apply(box, groups.map(function (g) { return group(g, parsed); }));
    if (focused) (focused.isConnected ? focused : part('input')).focus({ preventScroll: true });
  }
  // The one result that is selected, by keyboard or by pointer.
  function activate(a) {
    if (active) active.classList.remove('is-active');
    active = a;
    if (a && items.has(a)) a.classList.add('is-active');
  }
  // Scrolls the results box, never the page.
  function reveal(el) {
    var box = part('results'), b = box.getBoundingClientRect(), r = el.getBoundingClientRect();
    if (el === box.querySelector('a[href]')) box.scrollTop = 0; // with its group's label
    else if (r.top < b.top) box.scrollTop -= b.top - r.top;
    else if (r.bottom > b.bottom) box.scrollTop += r.bottom - b.bottom;
  }
  function say(text) { var s = part('status'); if (s && s.textContent !== text) s.textContent = text; }
  function busy(on) { var box = part('results'); if (box) box.setAttribute('aria-busy', String(on)); }

  /* ---------- running a query ---------- */
  function run() {
    var input = part('input'), box = part('results');
    if (!input || !box) return;
    clearTimeout(timer);
    clearTimeout(settle);
    var typed = input.value, q = typed.trim(), mine = ++turn;
    var current = function () { return mine === turn; };
    var unavailable = function () {
      showing = null;
      box.replaceChildren();
      toggle(part('empty'), false);
      toggle(part('error'), true);
      say('Search is not available right now. Please try again in a moment.');
    };
    toggle(part('clear'), typed);
    busy(true);
    load().then(async function () {
      if (!current()) return;
      toggle(part('error'), false);
      if (!q) {
        var type = filter || 'sermon', all = index.latest(type), rows = all.slice(0, filter ? shown : PER_GROUP);
        showing = null;
        draw(rows.length ? [{
          type: type, rows: rows.map(function (it) { return { item: it }; }),
          label: type === 'sermon' ? 'Latest sermons' : LABELS[type], more: filter && all.length > rows.length ? 'Show more' : ''
        }] : []);
        toggle(part('empty'), false);
        say('');
        return;
      }
      // What the records alone can answer goes up at once; the transcripts,
      // which may need a file each, follow.
      var full = index.search(typed, { filter: filter });
      var quick = await Promise.race([full, new Promise(function (r) { setTimeout(r, 60); })]);
      if (!quick) {
        var first = await index.search(typed, { filter: filter, transcripts: false });
        if (current() && first.hits.length) {
          toggle(part('empty'), false);
          await results(first, current);
          if (current()) showing = { term: cleanTerm(q), count: first.hits.length, filter: filter || 'all' };
        }
      }
      var res = await full;
      if (!current()) return;
      var n = res.hits.length, none = part('empty');
      if (!n && res.failed) { unavailable(); return; } // cannot tell "nothing" from "could not look"
      await results(res, current);
      if (!current()) return;
      toggle(none, !n);
      if (none && slot(none, 'query')) slot(none, 'query').textContent = q;
      say(!n ? 'No results for ' + q
        : (res.relaxed ? 'No exact match. Showing ' : '') + n + (res.capped ? ' or more' : '') + (n === 1 ? ' result' : ' results') + ' for ' + (res.relaxed ? 'part of your search' : q));
      settled(q, n);
    }).catch(function (e) {
      if (w.console) console.warn('[site search]', e);
      if (!current()) return;
      if (e.stage) sendError(e.stage);
      unavailable();
    }).then(function () { if (current()) busy(false); });
  }
  async function results(res, current) {
    var by = new Map(), groups = [];
    res.hits.forEach(function (h) { if (!by.has(h.item.type)) by.set(h.item.type, []); by.get(h.item.type).push(h); });
    by.forEach(function (hits, type) {
      var rows = hits.slice(0, filter ? shown : PER_GROUP).map(function (h) { return { item: h.item, hit: h }; });
      var left = hits.length > rows.length;
      groups.push({
        type: type, rows: rows, label: LABELS[type] + (res.capped ? '' : ' (' + hits.length + ')'),
        more: filter ? (left ? 'Show more' : '') : left || res.capped ? 'See all' + (res.capped ? '' : ' ' + hits.length) + ' in ' + LABELS[type] : ''
      });
    });
    // Snippets may need a sermon's text. Give them a moment so the list does not
    // jump, then draw anyway and let the late ones drop in.
    var rows = [].concat.apply([], groups.map(function (g) { return g.rows; }));
    var all = Promise.all(rows.map(function (r) {
      return index.snippet(r.hit, res.parsed).then(function (s) {
        r.snippet = s;
        if (r.drawn && current()) card(r, res.parsed);
      });
    }));
    await Promise.race([all, new Promise(function (r) { setTimeout(r, 400); })]);
    if (!current()) return;
    draw(groups, res.parsed);
    rows.forEach(function (r) { r.drawn = true; });
  }

  function setFilter(value) {
    filter = TYPES.indexOf(value) < 0 ? '' : value;
    shown = PAGE;
    part('results').scrollTop = 0;
    paintFilters();
    run();
  }
  function paintFilters() {
    host().querySelectorAll('[vci-search="filter"]').forEach(function (b) {
      var on = (b.getAttribute('vci-search-value') || 'all') === (filter || 'all');
      b.setAttribute('aria-pressed', String(on));
      b.classList.toggle('is-active', on);
    });
  }

  /* ---------- opening, typing, keys ---------- */
  function focusInput() {
    var input = part('input');
    if (!input || d.activeElement === input) return;
    input.focus({ preventScroll: true });
    input.select();
  }
  function opened() {
    sent = {};
    showing = null;
    send('search_open', { method: shortcut ? 'shortcut' : 'button' });
    shortcut = false;
    paintFilters();
    run();
    // narthex focuses the close button as it opens. Take over straight after,
    // inside the same tap so phones bring up the keyboard, and once more in case
    // the modal was still fading in and refused focus.
    Promise.resolve().then(focusInput);
    setTimeout(focusInput, 60);
    load().then(function () {
      setTimeout(function () {
        heal().then(function (changed) { if (changed && isOpen() && !part('results').contains(d.activeElement)) run(); });
      }, 300);
    }, function () { /* run() reports it */ });
  }
  d.addEventListener('vci:modal:open', function (e) { if (e.detail && e.detail.key === KEY) opened(); });
  d.addEventListener('vci:modal:close', function (e) {
    if (!e.detail || e.detail.key !== KEY) return;
    sendSearch();
    turn++;
    clearTimeout(timer);
    busy(false);
  });
  // The media player swapped a new page in under an open search.
  d.addEventListener('ctk:player:navigate', function () { nodes.clear(); if (isOpen()) w.vci.modal.close(KEY, false); });

  function warm(e) {
    if (e.target.closest && e.target.closest('[vci-modal="open"][vci-modal-key="' + KEY + '"]')) load().catch(function () { /* opening tries again */ });
  }
  d.addEventListener('pointerover', warm, { passive: true });
  d.addEventListener('focusin', function (e) {
    warm(e);
    var box = part('results');
    activate(box && box.contains(e.target) ? e.target.closest('a[href],button') : null);
  });
  // pointermove, not pointerover: results drawn under a resting pointer are not a choice.
  var seen = '';
  d.addEventListener('pointermove', function (e) {
    var at = e.screenX + ',' + e.screenY;
    if (at === seen || e.pointerType === 'touch') return;
    seen = at;
    var a = e.target.closest && e.target.closest(RESULT);
    if (a !== active && (a || !active || !active.contains(d.activeElement))) activate(a);
  }, { passive: true });

  d.addEventListener('input', function (e) {
    if (e.target !== part('input')) return;
    toggle(part('clear'), e.target.value);
    shown = PAGE;
    clearTimeout(timer);
    clearTimeout(settle);
    showing = null;
    hurry = false;
    turn++; // whatever is on its way answers the old query
    timer = setTimeout(function () { part('results').scrollTop = 0; run(); }, e.target.value.trim() ? WAIT : 0);
  });

  d.addEventListener('click', function (e) {
    if (!e.target.closest || !e.target.closest(HOST)) return;
    var control = e.target.closest('[vci-search="filter"],[vci-search="clear"],[data-search-more]');
    if (control) {
      e.preventDefault();
      if (control.hasAttribute('data-search-more')) {
        if (filter) { shown += PAGE; run(); } else { focusInput(); setFilter(control.getAttribute('data-search-more')); }
      } else if (control.getAttribute('vci-search') === 'clear') {
        part('input').value = '';
        focusInput();
        run();
      } else setFilter(control.getAttribute('vci-search-value'));
      return;
    }
    var a = e.target.closest(RESULT);
    if (!a) return;
    sendSelect(a);
    // A result on the page we are already on: get out of its way first.
    if (a.pathname === location.pathname && !e.metaKey && !e.ctrlKey && !e.shiftKey) w.vci.modal.close(KEY, false);
  }, true);
  d.addEventListener('auxclick', function (e) { // middle click: a new tab
    var a = e.button === 1 && e.target.closest && e.target.closest(RESULT);
    if (a) sendSelect(a);
  }, true);

  function typing(el) { return !!(el && el.closest && (el.isContentEditable || el.closest('input,textarea,select'))); }
  d.addEventListener('keydown', function (e) {
    var input = part('input'), k = e.key || '';
    if (!input || e.isComposing || e.defaultPrevented) return;
    if ((k === '/' && !e.metaKey && !e.ctrlKey && !e.altKey) || (k.toLowerCase() === 'k' && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey)) {
      if (typing(e.target) || !w.vci || !w.vci.modal) return;
      e.preventDefault();
      if (isOpen()) { focusInput(); return; }
      shortcut = true;
      w.vci.modal.open(KEY);
      shortcut = false;
      return;
    }
    var box = part('results');
    if (!box || (e.target !== input && !box.contains(e.target))) return;
    if (k === 'ArrowDown' || k === 'ArrowUp') {
      var stops = Array.prototype.filter.call(box.querySelectorAll('a[href],button'), function (n) { return n.offsetParent; });
      var from = stops.indexOf(active), to = from + (k === 'ArrowDown' ? 1 : -1);
      e.preventDefault();
      if (from < 0 && k === 'ArrowUp') return;
      if (to < 0) { box.scrollTop = 0; input.focus({ preventScroll: true }); } else if (stops[to]) { stops[to].focus({ preventScroll: true }); reveal(stops[to]); }
    } else if (k === 'Enter' && e.target === input) {
      e.preventDefault(); // never submit a form around the field
      if (!input.value.trim()) return;
      var ready = showing && box.getAttribute('aria-busy') !== 'true';
      if (ready) sendSearch(); else { hurry = true; run(); }
      if (matchMedia('(hover: none)').matches) { input.blur(); return; } // "Search" on a phone keyboard: show the results
      var go = active || box.querySelector(RESULT);
      if (go && ready) go.click();
    }
  });

  // A result links to its moment in a sermon, /media/<slug>#t=90. Put the
  // playhead there, without playing, and that line at the top of the transcript.
  function toMoment() {
    var m = /^#t=(\d+(?:\.\d+)?)$/.exec(location.hash), row = null;
    if (!m || !w.ctkPlayer) return;
    w.ctkPlayer.seek(+m[1], { play: false });
    d.querySelectorAll('[data-transcript="true"] a[href^="#t="]').forEach(function (a) {
      if (parseFloat(attr(a, 'href').slice(3)) <= +m[1] + 0.3) row = a.closest('p,li') || a;
    });
    for (var box = row && row.parentElement; box && box !== d.body; box = box.parentElement) {
      if (box.scrollHeight > box.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(box).overflowY)) {
        box.scrollTop += row.getBoundingClientRect().top - box.getBoundingClientRect().top;
        return;
      }
    }
  }
  if (d.readyState === 'complete') toMoment(); else w.addEventListener('load', toMoment);

  if (isOpen()) opened(); // ?modal=search opened it before this script ran
})();
