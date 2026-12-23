// AgenticDeck landing page: OS-aware download, release badge, tabs, lightbox, mobile nav.
(function () {
  'use strict';

  var REPO = 'agenticdeck/agenticdeck';
  var DL = 'https://github.com/' + REPO + '/releases/latest/download/';
  var BUILDS = {
    windows: { label: 'Download for Windows', sub: 'Portable .exe · x64', file: 'AgenticDeck-win-x64.exe', other: 'Windows (.exe)' },
    linux: { label: 'Download for Linux', sub: 'AppImage · Steam Deck ready', file: 'AgenticDeck-x86_64.AppImage', other: 'Linux / Steam Deck (.AppImage)' }
  };

  // --- OS-aware download button -------------------------------------------
  function detectOs() {
    var ua = navigator.userAgent || '';
    if (/Windows/i.test(ua)) return 'windows';
    if (/Linux|X11|CrOS/i.test(ua) && !/Android/i.test(ua)) return 'linux';
    return null; // macOS, mobile, unknown: no native build, fall back to Windows + Linux link
  }

  function setupDownload() {
    var os = detectOs();
    var main = BUILDS[os || 'windows'];
    var alt = BUILDS[os === 'linux' ? 'windows' : 'linux'];

    var primary = document.getElementById('download-primary');
    var label = document.getElementById('download-label');
    var sub = document.getElementById('download-sub');
    var other = document.getElementById('download-other');

    primary.href = DL + main.file;
    label.textContent = main.label;
    sub.textContent = os ? main.sub : main.sub + ' · also on Linux';
    other.href = DL + alt.file;
    other.textContent = alt.other;

    // The top-bar Download button downloads the same build.
    document.querySelectorAll('.js-download').forEach(function (a) {
      a.href = DL + main.file;
    });
  }

  // --- Latest release badge ------------------------------------------------
  function daysAgo(iso) {
    var days = Math.floor((Date.now() - new Date(iso).getTime()) / 86400000);
    if (!isFinite(days) || days < 0) return null;
    if (days === 0) return 'released today';
    if (days === 1) return 'released 1 day ago';
    return 'released ' + days + ' days ago';
  }

  function showBadge(data) {
    var badge = document.getElementById('version-badge');
    if (!data || !data.tag_name || !data.published_at) return;
    var when = daysAgo(data.published_at);
    if (!when) return;
    var tag = /^v/i.test(data.tag_name) ? data.tag_name : 'v' + data.tag_name;
    badge.textContent = tag + ' \u2022 ' + when;
    if (data.html_url) badge.href = data.html_url;
    badge.hidden = false;
  }

  function setupBadge() {
    var KEY = 'agenticdeck-latest-release';
    try {
      var cached = JSON.parse(sessionStorage.getItem(KEY) || 'null');
      if (cached && Date.now() - cached.at < 10 * 60 * 1000) { showBadge(cached.data); return; }
    } catch (e) { /* storage unavailable: just fetch */ }

    if (!window.fetch) return;
    fetch('https://api.github.com/repos/' + REPO + '/releases/latest', {
      headers: { Accept: 'application/vnd.github+json' }
    })
      .then(function (res) {
        // 403/429 = rate limited, 404 = no release yet: keep the badge hidden.
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (data) {
        var slim = { tag_name: data.tag_name, published_at: data.published_at, html_url: data.html_url };
        try { sessionStorage.setItem(KEY, JSON.stringify({ at: Date.now(), data: slim })); } catch (e) { /* ignore */ }
        showBadge(slim);
      })
      .catch(function () { document.getElementById('version-badge').hidden = true; });
  }

  // --- Tabs ----------------------------------------------------------------
  function setupTabs() {
    var tabs = Array.prototype.slice.call(document.querySelectorAll('[role="tab"]'));
    function select(tab, focus) {
      tabs.forEach(function (t) {
        var on = t === tab;
        t.setAttribute('aria-selected', on ? 'true' : 'false');
        t.tabIndex = on ? 0 : -1;
        document.getElementById(t.getAttribute('aria-controls')).hidden = !on;
      });
      if (focus) tab.focus();
    }
    tabs.forEach(function (tab, i) {
      tab.addEventListener('click', function () { select(tab, false); });
      tab.addEventListener('keydown', function (e) {
        var next = null;
        if (e.key === 'ArrowRight') next = tabs[(i + 1) % tabs.length];
        else if (e.key === 'ArrowLeft') next = tabs[(i - 1 + tabs.length) % tabs.length];
        else if (e.key === 'Home') next = tabs[0];
        else if (e.key === 'End') next = tabs[tabs.length - 1];
        if (next) { e.preventDefault(); select(next, true); }
      });
    });
  }

  // --- Lightbox ------------------------------------------------------------
  function setupLightbox() {
    var box = document.getElementById('lightbox');
    var img = document.getElementById('lightbox-img');
    var cap = document.getElementById('lightbox-caption');
    var lastFocus = null;

    function close() {
      box.hidden = true;
      img.removeAttribute('src');
      document.body.style.overflow = '';
      if (lastFocus) lastFocus.focus();
    }

    document.querySelectorAll('.shot').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var thumb = btn.querySelector('img');
        lastFocus = btn;
        img.src = btn.getAttribute('data-full') || thumb.src;
        img.alt = thumb ? thumb.alt : '';
        cap.textContent = btn.getAttribute('data-caption') || '';
        box.hidden = false;
        document.body.style.overflow = 'hidden';
        box.querySelector('.lightbox-close').focus();
      });
    });

    box.addEventListener('click', function (e) { if (e.target !== img) close(); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !box.hidden) close(); });
  }

  // --- Mobile nav ----------------------------------------------------------
  function setupNav() {
    var toggle = document.querySelector('.nav-toggle');
    var nav = document.getElementById('nav');
    function set(open) {
      nav.classList.toggle('open', open);
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      toggle.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
    }
    toggle.addEventListener('click', function () { set(!nav.classList.contains('open')); });
    nav.addEventListener('click', function (e) { if (e.target.closest('a')) set(false); });
  }

  setupDownload();
  setupBadge();
  setupTabs();
  setupLightbox();
  setupNav();
})();
