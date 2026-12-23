// Just enough of narthex's modal for the tests: same attributes, class, events, focus, and ?modal=.
(function () {
  var host = function (k) { return document.querySelector('[vci-modal="dialog"][vci-modal-key="' + k + '"]'); };
  var emit = function (h, name, k) { h.dispatchEvent(new CustomEvent('vci:' + name, { bubbles: true, detail: { key: k, host: h } })); };
  var param = function (k) { var u = new URL(location.href); if (k) u.searchParams.set('modal', k); else u.searchParams.delete('modal'); history.replaceState(history.state, '', u); };
  var api = {
    isOpen: function (k) { var h = host(k); return !!h && h.classList.contains('is-visible'); },
    open: function (k) { var h = host(k); if (!h || api.isOpen(k)) return; param(k); emit(h, 'modal:open', k); h.classList.add('is-visible'); h.querySelector('[vci-modal="close"]').focus(); },
    close: function (k) { var h = host(k || 'search'); if (!h || !api.isOpen(k || 'search')) return; param(); emit(h, 'modal:close', k || 'search'); h.classList.remove('is-visible'); }
  };
  window.vci = { modal: api };
  document.addEventListener('click', function (e) {
    var t = e.target.closest('[vci-modal="open"],[vci-modal="close"]');
    if (t) { e.preventDefault(); api[t.getAttribute('vci-modal')]('search'); }
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') api.close('search'); });
  if (new URLSearchParams(location.search).get('modal') === 'search') api.open('search');
})();
