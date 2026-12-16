/* Christ the King — site analytics (GA4), lightweight and privacy-first.
 * Site settings → Custom code → Registered scripts, as `ctkAnalytics`, applied
 * site-wide in the footer with the attribute data-gtm-id="GTM-P8MDSVXL" (the
 * container holds the GA4 tag, G-BMXRT9BS26). Do not also add GA/GTM in
 * Site settings → Integrations: that would load it twice and ignore GPC.
 * Source of truth: webflow/registered/analytics.js.
 *
 * PRIVACY
 *   - Loads nothing at all when the browser sends Global Privacy Control or
 *     Do Not Track. No banner needed for that path: the visitor already said no.
 *   - GA4 does not store IPs. Turn Google Signals and ad personalization OFF
 *     in GA4 Admin (Data collection) — they are property settings now.
 *   - Never sends what anyone types. The Connect form reports field NAMES and
 *     counts only, and never which interests were ticked (that is religious
 *     information).
 *   - Event params are short labels built from the page (section, button
 *     text), not visitor data.
 *
 * EVENTS (GA4 → Reports → Engagement → Events; mark the * ones as key events)
 *   get_directions *      { location }            Get Directions taps (hero, nav, location section, footer…)
 *   connect_cta_click     { location, link_text } any link to /connect
 *   connect_page_view     { entry_location }      landing on /connect: which CTA brought them ('none' = typed/external)
 *   connect_form_start    { form, entry_location } first interaction with the Connect form
 *   connect_form_field    { form, field }         a field left with something in it (field name only)
 *   Drop-off = connect_form_start → connect_form_field (per field) →
 *   connect_form_success, as a GA4 funnel exploration. (No "abandon" event:
 *   the Google tag drops anything queued after the page is hidden, so it
 *   never arrived from phones.)
 *   connect_form_submit   { form, fields_completed, interests_count }
 *   connect_form_success *{ form, entry_location }
 *   connect_form_error    { form }
 *   give_click *          { location, destination }
 *   contact_click         { method: email|phone, location }
 *   Every media_* event also carries the sermon actually playing (read from
 *   the page's JSON-LD when it was mounted, not from whatever page is open):
 *     media_title, media_series, media_speaker, media_type (Sermon|Exhortation…), media_date
 *   media_play            { mode: watch|listen }  first play of each sermon
 *   media_progress        { mode, percent }       position reached: 10 / 25 / 50 / 75 / 90
 *   media_complete *      { mode }                reached 95%, or the player reported it ended
 *   media_engaged         { mode, minutes }       minutes actually played: 1 / 5 / 10 / 20 / 30 / 45 / 60
 *                                                 (play time, so seeking ahead doesn't count)
 *   media_mode            { mode }                Listen/Watch switch
 *   page_view             (sent for the media player's in-place navigation, which GA cannot see)
 *   livestream_status     { state: live|offline } what /livestream showed once it resolved (and later going live)
 *   livestream_watch      { minutes }             minutes with the live stream on screen: 1 / 5 / 15 / 30 / 60
 *   livestream_open_youtube                       "Watch on YouTube" taps
 *   external_click        { platform, location }  apple_podcasts / spotify / youtube / sing_your_part
 *   form_success          { form }                any Webflow form other than Connect succeeded (form name only),
 *                                                 e.g. "Livestream Problem"
 *   (Prefixed connect_ so they never mix with GA's own Enhanced Measurement
 *   form_start / form_submit, which fire for every form.)
 *   Outbound links, scroll, file downloads and site search come from GA4
 *   Enhanced Measurement (turn it on in the data stream settings).
 */
(function () {
  'use strict';
  var w = window, d = document, nav = navigator;
  var me = d.currentScript;
  var GTM_ID = (me && me.getAttribute('data-gtm-id')) || '';
  if (!/^GTM-[A-Z0-9]+$/.test(GTM_ID)) return;
  if (nav.globalPrivacyControl === true || nav.doNotTrack === '1' || w.doNotTrack === '1') return;
  if (w.ctkAnalytics) return;

  /* ---------- Google Tag Manager (holds the GA4 tag, G-BMXRT9BS26) ----------
     The container's Google tag sends the page_view and Enhanced Measurement;
     this file only adds events. No gtag('config') here, or every page view
     would be counted twice. Signals / ad personalization: off in GA4 Admin. */
  w.dataLayer = w.dataLayer || [];
  function gtag() { w.dataLayer.push(arguments); }
  w.gtag = w.gtag || gtag;
  w.dataLayer.push({ 'gtm.start': new Date().getTime(), event: 'gtm.js' });
  // Tag Manager (~180KB) waits until the page has finished loading and the
  // browser is idle, so it never competes with the page's own scripts, fonts,
  // and images. Events pushed before then queue in dataLayer and are sent
  // when it arrives; GTM reads gtm.start above, so timings stay correct.
  function loadGtm() {
    var s = d.createElement('script');
    s.async = true;
    s.src = 'https://www.googletagmanager.com/gtm.js?id=' + encodeURIComponent(GTM_ID);
    d.head.appendChild(s);
  }
  function whenIdle() {
    if (w.requestIdleCallback) w.requestIdleCallback(loadGtm, { timeout: 2000 });
    else setTimeout(loadGtm, 1);
  }
  if (d.readyState === 'complete') whenIdle();
  else w.addEventListener('load', whenIdle, { once: true });

  // GA4's Google tag already flushes queued events with sendBeacon on unload,
  // so clicks that navigate away (Get Directions, Connect) still arrive.
  function send(name, params) { w.gtag('event', name, params || {}); }

  /* ---------- where on the page a click came from ---------- */
  function slug(t) {
    return String(t || '').toLowerCase().replace(/[’']/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);
  }
  function locationOf(el) {
    if (el.closest('nav, .navbar')) return 'nav';
    if (el.closest('footer, .footer')) return 'footer';
    var sec = el.closest('section');
    if (!sec) return 'page';
    var cls = (sec.className.split(' ')[0] || '');
    if (cls && cls !== 'section') return slug(cls.replace(/^section[_-]?/, '')) || 'section';
    var h = sec.querySelector('h1, h2, h3, .text-style-eyebrow');
    return h ? slug(h.textContent) : 'section';
  }
  function textOf(a) { return (a.textContent || a.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 60); }

  var ENTRY_KEY = 'ctk:connect-entry';
  function remember(v) { try { sessionStorage.setItem(ENTRY_KEY, v); } catch (e) {} }
  function recall() { try { return sessionStorage.getItem(ENTRY_KEY) || 'none'; } catch (e) { return 'none'; } }

  /* ---------- clicks ---------- */
  d.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[href]');
    if (!a) return;
    var href = a.getAttribute('href') || '';
    var loc = locationOf(a);
    var path = href.replace(/^https?:\/\/(www\.)?christtheking\.build/, '').split(/[?#]/)[0];

    if (path === '/directions' || /google\.[^/]+\/maps|maps\.apple\.com|goo\.gl\/maps/.test(href)) {
      send('get_directions', { location: loc });
    } else if (path === '/connect') {
      remember(loc + (location.pathname === '/' ? '' : '@' + location.pathname));
      send('connect_cta_click', { location: loc, link_text: textOf(a) });
    } else if (/subsplash\.com\/.*give/.test(href) || path === '/give') {
      send('give_click', { location: loc, destination: path === '/give' ? 'give_page' : 'online_giving' });
    } else if (/^mailto:/i.test(href)) {
      send('contact_click', { method: 'email', location: loc });
    } else if (/^tel:/i.test(href)) {
      send('contact_click', { method: 'phone', location: loc });
    } else if (a.closest('.livestream-live-only') || /^https?:\/\/livestream\.christtheking\.build/.test(href)) {
      send('livestream_open_youtube', { location: loc });
    } else {
      var platform = /podcasts\.apple\.com/.test(href) ? 'apple_podcasts'
        : /open\.spotify\.com/.test(href) ? 'spotify'
        : /(youtube\.com|youtu\.be)/.test(href) ? 'youtube'
        : /singyourpart\.app/.test(href) ? 'sing_your_part' : '';
      if (platform) send('external_click', { platform: platform, location: loc });
    }
  }, true);

  /* ---------- Connect page: entry + form funnel ---------- */
  function connectFunnel() {
    var form = d.getElementById('connect-form');
    if (!form || form.__ctkTracked) return;
    form.__ctkTracked = true;
    var FORM = 'connect';
    var entry = recall();
    send('connect_page_view', { entry_location: entry });

    var started = false, done = {};
    function fieldName(el) {
      if (el.type === 'checkbox') return 'interests';
      var n = (el.getAttribute('data-name') || el.name || el.id || '').toLowerCase();
      return slug(n.replace(/^connect-/, '')) || 'field';
    }
    form.addEventListener('focusin', function (e) {
      var el = e.target;
      if (!/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.type === 'submit' || el.type === 'hidden') return;
      if (!started) { started = true; send('connect_form_start', { form: FORM, entry_location: entry }); }
    });
    form.addEventListener('change', function (e) {
      var el = e.target, f = fieldName(el);
      var filled = el.type === 'checkbox' ? form.querySelectorAll('input[type=checkbox]:checked').length > 0 : String(el.value || '').trim() !== '';
      if (filled && !done[f]) { done[f] = true; send('connect_form_field', { form: FORM, field: f }); }
    });
    var failed = false;
    form.addEventListener('submit', function () {
      failed = false;
      send('connect_form_submit', {
        form: FORM,
        fields_completed: Object.keys(done).length,
        interests_count: form.querySelectorAll('input[type=checkbox]:checked').length
      });
    });
    // Webflow shows .w-form-done / .w-form-fail after its AJAX submit.
    var wrap = form.parentElement;
    var okEl = wrap && wrap.querySelector('.w-form-done'), failEl = wrap && wrap.querySelector('.w-form-fail');
    var reported = false;
    function check() {
      if (okEl && getComputedStyle(okEl).display !== 'none' && !reported) {
        reported = true; send('connect_form_success', { form: FORM, entry_location: entry });
        try { sessionStorage.removeItem(ENTRY_KEY); } catch (e) {}
      }
      if (failEl && !failed && getComputedStyle(failEl).display !== 'none') { failed = true; send('connect_form_error', { form: FORM }); }
    }
    if (wrap && w.MutationObserver) new MutationObserver(check).observe(wrap, { attributes: true, subtree: true, attributeFilter: ['style', 'class'] });
  }

  /* ---------- other Webflow forms: success only, by form name ---------- */
  function otherForms() {
    Array.prototype.forEach.call(d.querySelectorAll('.w-form'), function (wrap) {
      var form = wrap.querySelector('form');
      if (!form || form.id === 'connect-form' || wrap.__ctkTracked || !w.MutationObserver) return;
      var okEl = wrap.querySelector('.w-form-done');
      if (!okEl) return;
      wrap.__ctkTracked = true;
      var name = (form.getAttribute('data-name') || form.getAttribute('name') || form.id || 'form').slice(0, 60);
      var sent = false;
      new MutationObserver(function () {
        if (!sent && getComputedStyle(okEl).display !== 'none') { sent = true; send('form_success', { form: name }); }
      }).observe(wrap, { attributes: true, subtree: true, attributeFilter: ['style', 'class'] });
    });
  }

  /* ---------- sermon player (window.ctkPlayer emits on document) ----------
     While listening, the player keeps one sermon in the bar as the visitor moves
     around the site, and another sermon's page waits in "standby" until played.
     So the sermon is read from the page only when the page's own sermon is the
     one playing (no standby stage), and kept until a different one plays. */
  var item = null, ticker = null, lastTick = 0;
  var PCTS = [10, 25, 50, 75, 90], MINS = [1, 5, 10, 20, 30, 45, 60];

  function pageMedia() {
    var lds = d.querySelectorAll('script[type="application/ld+json"]');
    for (var i = 0; i < lds.length; i++) {
      var data; try { data = JSON.parse(lds[i].textContent); } catch (e) { continue; }
      var nodes = (data && data['@graph']) || [data];
      for (var j = 0; j < nodes.length; j++) {
        var n = nodes[j];
        if (!n || (n['@type'] !== 'VideoObject' && n['@type'] !== 'AudioObject')) continue;
        var path = String(n.url || '').replace(/^https?:\/\/[^/]+/, '').replace(/\/+$/, '');
        if (path && path !== location.pathname.replace(/\/+$/, '')) continue; // JSON-LD of another page
        return {
          key: path || location.pathname,
          params: {
            media_title: String(n.name || d.title).slice(0, 100),
            media_series: String((n.isPartOf && n.isPartOf.name) || '(none)').slice(0, 100),
            media_speaker: String((n.creator && n.creator.name) || '(unknown)').slice(0, 100),
            media_type: String(n.genre || '(unknown)').slice(0, 40),
            media_date: String(n.uploadDate || '').slice(0, 10)
          }
        };
      }
    }
    return null;
  }
  function withMedia(params, m) {
    var src = m || item, out = {};
    for (var k in params) out[k] = params[k];
    if (src) for (var p in src.params) out[p] = src.params[p];
    return out;
  }
  function modeOf(e) { return (e && e.detail && e.detail.mode) || (w.ctkPlayer && w.ctkPlayer.getMode && w.ctkPlayer.getMode()) || 'watch'; }

  function tick() {
    var now = Date.now(), dt = Math.min((now - lastTick) / 1000, 3);
    lastTick = now;
    var P = w.ctkPlayer;
    if (!item || !P || !P.isPlaying || !P.isPlaying()) return;
    var mode = P.getMode();
    item.secs += dt;
    while (item.mins < MINS.length && item.secs >= MINS[item.mins] * 60) {
      send('media_engaged', withMedia({ mode: mode, minutes: MINS[item.mins] }));
      item.mins++;
    }
    var t = P.getTime(), dur = P.getDuration();
    if (!(dur > 60) || !(t >= 0)) return;
    var pct = t / dur * 100;
    while (item.pct < PCTS.length && pct >= PCTS[item.pct]) {
      send('media_progress', withMedia({ mode: mode, percent: PCTS[item.pct] }));
      item.pct++;
    }
    if (pct >= 95) complete(mode);
  }
  function complete(mode) {
    if (!item || item.complete) return;
    item.complete = true;
    send('media_complete', withMedia({ mode: mode }));
  }

  d.addEventListener('ctk:player:play', function (e) {
    var m = d.querySelector('[data-player-mode="standby"]') ? null : pageMedia();
    if (m && (!item || item.key !== m.key)) item = { key: m.key, params: m.params, played: false, secs: 0, mins: 0, pct: 0, complete: false };
    if (!item) item = { key: location.pathname, params: { media_title: d.title.slice(0, 100) }, played: false, secs: 0, mins: 0, pct: 0, complete: false };
    if (!item.played) { item.played = true; send('media_play', withMedia({ mode: modeOf(e) })); }
    if (!ticker) { lastTick = Date.now(); ticker = setInterval(tick, 1000); }
  });
  d.addEventListener('ctk:player:pause', function () { tick(); });
  d.addEventListener('ctk:player:ended', function (e) { complete(modeOf(e)); });
  d.addEventListener('ctk:player:mode', function (e) {
    var standby = d.querySelector('[data-player-mode="standby"]');
    send('media_mode', withMedia({ mode: modeOf(e) }, standby ? item : (pageMedia() || item)));
  });

  /* ---------- /livestream: live or offline, and minutes watched ----------
     Reads what livestreamresolver shows (player vs offline message); no hooks
     into that script, and nothing about the visitor. */
  var LIVE_MINS = [1, 5, 15, 30, 60];
  function livestream() {
    var iframe = d.getElementById('livestream-iframe');
    var player = d.querySelector('.livestream-player');
    var offline = d.querySelector('.livestream-offline');
    if (!iframe || !player || !offline || iframe.__ctkTracked) return;
    iframe.__ctkTracked = true;
    var msg = offline.querySelector('.livestream-offline-content');
    var last = null, watched = 0, next = 0, at = Date.now();
    function state() {
      if (/youtube\.com\/embed\//.test(iframe.src || '') && getComputedStyle(player).display !== 'none') return 'live';
      if (getComputedStyle(offline).display !== 'none' && (!msg || getComputedStyle(msg).display !== 'none')) return 'offline';
      return null;
    }
    function check() {
      var s = state();
      if (s && s !== last) { last = s; send('livestream_status', { state: s }); }
    }
    if (w.MutationObserver) {
      var mo = new MutationObserver(check);
      mo.observe(iframe, { attributes: true, attributeFilter: ['src'] });
      mo.observe(player, { attributes: true, attributeFilter: ['style', 'class'] });
      mo.observe(offline, { attributes: true, subtree: true, attributeFilter: ['style', 'class'] });
    }
    check();
    var timer = setInterval(function () {
      if (!d.contains(iframe)) { clearInterval(timer); return; } // left the page in place
      var now = Date.now(), dt = Math.min((now - at) / 1000, 20);
      at = now;
      check();
      if (last !== 'live' || d.hidden) return;
      watched += dt;
      while (next < LIVE_MINS.length && watched >= LIVE_MINS[next] * 60) {
        send('livestream_watch', { minutes: LIVE_MINS[next] });
        next++;
      }
    }, 10000);
  }

  function pageInit() { connectFunnel(); otherForms(); livestream(); }

  // In-place navigation while audio plays: GA never sees a page load, so report it.
  d.addEventListener('ctk:player:navigate', function () {
    send('page_view', { page_location: location.href, page_title: d.title });
    setTimeout(pageInit, 0);
  });

  if (d.readyState === 'loading') d.addEventListener('DOMContentLoaded', pageInit);
  else pageInit();

  w.ctkAnalytics = { send: send };
})();
