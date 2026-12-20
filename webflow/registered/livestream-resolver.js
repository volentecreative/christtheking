/* Christ the King — livestream page.
 * Site settings → Custom code → Registered scripts, as `LivestreamResolver`,
 * applied to the /livestream page only, in the footer. Served from jsDelivr,
 * pinned to a commit. Source of truth: webflow/registered/livestream-resolver.js.
 * Earlier versions were uploaded to Webflow directly; old copies are in
 * live-worker/site/.
 */
// Livestream page: asks livestream.christtheking.build (CTK Worker) what is live.
// Spinner until the first answer; then the player + live-only UI, or the offline message.
// 2.5.0: keeps checking every minute while live too, and switches back to the
// offline message when the stream ends (2.4.0 stopped checking once live).
// 2.6.0: sound. Browsers only autoplay muted, and 2.5.0 also hid the controls, so
// there was no way to unmute. Now the YouTube controls show, and a "Tap for sound"
// button over the player unmutes it (via the IFrame API's postMessage commands).
// 2.6.1: same code, now served from this repo through jsDelivr, not inline.
(function () {
  var iframe = document.getElementById('livestream-iframe');
  var player = document.querySelector('.livestream-player');
  var offline = document.querySelector('.livestream-offline');
  if (!iframe || !player || !offline) return;
  var loading = offline.querySelector('.livestream-loading');
  var message = offline.querySelector('.livestream-offline-content');
  var timer;
  var liveId = null;

  // Let the player inherit this page's autoplay permission, so unmuting after a
  // tap here doesn't make YouTube pause it.
  iframe.setAttribute('allow', 'autoplay; encrypted-media; picture-in-picture; fullscreen');
  iframe.setAttribute('allowfullscreen', '');

  var unmute = document.createElement('button');
  unmute.type = 'button';
  unmute.textContent = '\uD83D\uDD07 Tap for sound';
  unmute.setAttribute('aria-label', 'Turn on sound');
  unmute.style.cssText = 'position:absolute;top:12px;left:12px;z-index:5;display:none;' +
    'padding:8px 14px;border:0;border-radius:999px;background:rgba(0,0,0,.75);color:#fff;' +
    'font:600 14px/1.2 system-ui,sans-serif;cursor:pointer';
  var host = iframe.parentNode;
  if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
  host.appendChild(unmute);

  function yt(func, args) {
    if (!iframe.contentWindow) return;
    iframe.contentWindow.postMessage(JSON.stringify({ event: 'command', func: func, args: args || [] }), '*');
  }

  unmute.addEventListener('click', function () {
    yt('unMute');
    yt('setVolume', [100]);
    yt('playVideo');
    unmute.style.display = 'none';
  });

  function show(sel, display) {
    document.querySelectorAll(sel).forEach(function (el) { el.style.display = display; });
  }

  function showOffline() {
    if (liveId) {
      liveId = null;
      iframe.removeAttribute('src');
      unmute.style.display = 'none';
      player.style.display = 'none';
      offline.style.display = 'flex';
      show('.livestream-live-only', 'none');
      show('.live-badge', 'none');
      show('[data-livestream="offline-only"]', '');
    }
    if (loading) loading.style.display = 'none';
    if (message) message.style.display = 'flex';
  }

  function showLive(t) {
    player.style.display = 'block';
    offline.style.display = 'none';
    show('.livestream-live-only', 'block');
    show('.live-badge', 'flex');
    show('[data-livestream="offline-only"]', 'none');
    document.querySelectorAll('.livestream-live-only a').forEach(function (a) { a.href = t.url; });
    // Only (re)load the player when the stream changes, so a viewer isn't interrupted.
    if (liveId !== t.videoId) {
      liveId = t.videoId;
      iframe.src = 'https://www.youtube.com/embed/' + t.videoId +
        '?autoplay=1&mute=1&controls=1&rel=0&playsinline=1&enablejsapi=1' +
        '&origin=' + encodeURIComponent(location.origin);
      unmute.style.display = 'block';
    }
  }

  function check() {
    fetch('https://livestream.christtheking.build/status', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (t) {
        if (t && t.state === 'live' && t.videoId) showLive(t);
        // A failed check while live keeps the player up; only a clear answer ends it.
        else if (t || !liveId) showOffline();
        schedule();
      })
      .catch(function () { if (!liveId) showOffline(); schedule(); });
  }

  function schedule() {
    clearTimeout(timer);
    if (!document.hidden) timer = setTimeout(check, 60000);
  }

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) check();
  });

  setTimeout(function () { if (!liveId) showOffline(); }, 8000);
  check();
})();
