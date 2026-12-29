// AgenticDeck landing page: OS-aware download buttons, release note, the two demos, mobile menu.
// Download links and the default demo states are in the HTML, so they work without this file.
(function () {
  'use strict';

  var REPO = 'agenticdeck/agenticdeck';

  function all(selector) {
    return Array.prototype.slice.call(document.querySelectorAll(selector));
  }

  // Highlight the build for this system; the other one stays available.
  function setupDownloads() {
    var ua = navigator.userAgent || '';
    var os = /Windows/i.test(ua) ? 'windows'
      : /Linux|X11/i.test(ua) && !/Android/i.test(ua) ? 'linux' : null;
    if (!os) return;
    all('.btn[data-os]').forEach(function (a) {
      a.classList.toggle('is-other', a.getAttribute('data-os') !== os);
    });
  }

  // "v1.2.3, released 2 days ago". Stays hidden when offline, rate limited or without a release.
  function showRelease(data) {
    var link = document.getElementById('version-badge');
    if (!data || !data.tag_name || !data.published_at) return;
    var days = Math.floor((Date.now() - new Date(data.published_at).getTime()) / 86400000);
    if (!isFinite(days) || days < 0) return;
    var when = days === 0 ? 'today' : days === 1 ? 'yesterday' : days + ' days ago';
    link.textContent = data.tag_name + ', released ' + when;
    link.hidden = false;
  }

  // No public build yet: direct file links would be 404s, so point at the releases page instead.
  function showNoRelease() {
    all('.btn[data-os]').forEach(function (link) {
      link.href = 'https://github.com/' + REPO + '/releases';
      link.textContent = link.getAttribute('data-os') === 'windows' ? 'Windows build coming soon' : 'Linux build coming soon';
    });
    all('[data-checksum]').forEach(function (el) { el.hidden = true; });
    all('[data-release-note]').forEach(function (el) {
      el.textContent = 'The first public build is on its way. It will be free, with no installer.';
    });
  }

  function setupRelease() {
    var KEY = 'agenticdeck-latest-release';
    try {
      var cached = JSON.parse(sessionStorage.getItem(KEY) || 'null');
      if (cached && Date.now() - cached.at < 10 * 60 * 1000) { showRelease(cached.data); return; }
    } catch (e) { /* storage unavailable: just fetch */ }

    fetch('https://api.github.com/repos/' + REPO + '/releases/latest')
      .then(function (res) {
        if (res.status === 404) { showNoRelease(); throw new Error('no release'); }
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (data) {
        var slim = { tag_name: data.tag_name, published_at: data.published_at };
        try { sessionStorage.setItem(KEY, JSON.stringify({ at: Date.now(), data: slim })); } catch (e) { /* ignore */ }
        showRelease(slim);
      })
      .catch(function () { /* keep the link hidden */ });
  }

  // A group of buttons where exactly one is pressed.
  function setupChoice(selector, onPick) {
    var buttons = all(selector);
    buttons.forEach(function (button) {
      button.addEventListener('click', function () {
        buttons.forEach(function (b) { b.setAttribute('aria-pressed', b === button ? 'true' : 'false'); });
        onPick(button);
      });
    });
  }

  function setupNav() {
    var toggle = document.querySelector('.nav-toggle');
    var nav = document.getElementById('nav');
    function set(open) {
      nav.classList.toggle('open', open);
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
    toggle.addEventListener('click', function () { set(!nav.classList.contains('open')); });
    nav.addEventListener('click', function (e) { if (e.target.closest('a')) set(false); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && nav.classList.contains('open')) { set(false); toggle.focus(); }
    });
  }

  function setupWindowsDownloadModal() {
    var dialog = document.getElementById('win-download-dialog');
    if (!dialog || typeof dialog.showModal !== 'function') return;

    all('a.btn[data-os="windows"]').forEach(function (link) {
      link.addEventListener('click', function (e) {
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        if (!/\.exe(\?|$)/i.test(link.getAttribute('href') || '')) return;
        // Let the native link start the download immediately, and show the SmartScreen guide.
        if (!dialog.open) dialog.showModal();
      });
    });

    all('#win-download-dialog [data-close-modal]').forEach(function (btn) {
      btn.addEventListener('click', function () { dialog.close(); });
    });

    dialog.addEventListener('click', function (e) {
      if (e.target === dialog) dialog.close();
    });
  }

  setupDownloads();
  setupWindowsDownloadModal();
  setupChoice('[data-agent]', function (button) {
    all('[data-agent-name]').forEach(function (el) { el.textContent = button.textContent; });
  });
  setupChoice('[data-chain]', function (button) {
    var id = 'chain-' + button.getAttribute('data-chain');
    all('.chain').forEach(function (list) { list.hidden = list.id !== id; });
  });
  setupNav();
  setupRelease();
})();
