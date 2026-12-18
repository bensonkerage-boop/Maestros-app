/* MASMS app-update: checks for a newer version automatically, with no button to press.
   Android app, installed from Google Play:  Play "in-app update", fully automatic: the update downloads in the background and is installed
                                              by itself when the app is in the background or nobody is typing; an urgent release
                                              (priority 4-5) runs the full-screen Play update flow straight away.
   Android app, installed from an APK file:   asks GET /api/app-version and shows an "Update available" banner that opens the download link.
   Website / installed web app / live-URL app: the service worker is re-checked; when a new build has loaded the app saves and
                                              reloads into it by itself as soon as nobody is typing (no banner).
   When it checks: shortly after start, every time the app comes back to the foreground, and every 5 minutes while open (website / live-URL app:
   a tiny /version.json request compared with the build the page was loaded from); the Android Play / APK-file checks run at most hourly / every 6 hours.
   Failures (offline, server down) are silent and retried on the next trigger. "Later" hides a banner for 24 hours; a release
   below the server's minimum version cannot be dismissed. Data is saved to the device first, so nothing is lost by updating. */
(function () {
  if (window.MASMS_UPDATE) return;
  var START_DELAY = 4000, MIN_GAP = 3600e3, EVERY = 6 * 3600e3, SNOOZE = 24 * 3600e3, KEY = 'masmsUpdateSnooze';
  var WEB_GAP = 30e3, WEB_EVERY = 60e3;   // the web/live-site build check is a tiny request, so it runs often
  var lastCheck = 0, running = false, bannerEl = null, flexListener = false;

  function cap() { return window.Capacitor; }
  function isNative() { try { var C = cap(); return !!(C && typeof C.isNativePlatform === 'function' && C.isNativePlatform() && C.getPlatform() === 'android'); } catch (e) { return false; } }
  function plug(n) { try { var C = cap(); return (C && C.Plugins && C.Plugins[n]) || null; } catch (e) { return null; } }
  function now() { return Date.now(); }

  // ---- snooze ("Later") ----
  function snoozed(ver) {
    try { var o = JSON.parse(localStorage.getItem(KEY) || 'null'); return !!(o && o.v === String(ver) && now() - o.t < SNOOZE); } catch (e) { return false; }
  }
  function snooze(ver) { try { localStorage.setItem(KEY, JSON.stringify({ v: String(ver), t: now() })); } catch (e) {} }

  // ---- UI ----
  function el(tag, css, text) { var e = document.createElement(tag); if (css) e.style.cssText = css; if (text) e.textContent = text; return e; }
  function hide() { if (bannerEl && bannerEl.parentNode) bannerEl.parentNode.removeChild(bannerEl); bannerEl = null; }
  // opts: {title, text, action:{label,fn}, later:fn|null, force:bool, progress:bool}
  function show(opts) {
    hide();
    if (!document.body) return;
    if (!opts.force) return;   // the blue card at the bottom is gone: updates are applied silently; only a required update still blocks the screen
    var wrap;
    if (opts.force) {
      wrap = el('div', 'position:fixed;inset:0;z-index:2147483000;background:rgba(10,20,45,.88);display:flex;align-items:center;justify-content:center;padding:20px;font-family:Inter,system-ui,sans-serif');
    } else {
      wrap = el('div', 'position:fixed;left:0;right:0;bottom:0;z-index:2147483000;display:flex;justify-content:center;padding:0 12px calc(12px + env(safe-area-inset-bottom,0px));pointer-events:none;font-family:Inter,system-ui,sans-serif');
    }
    var card = el('div', 'pointer-events:auto;background:#152c58;color:#fff;border-radius:14px;padding:14px 16px;max-width:440px;width:100%;box-shadow:0 8px 30px rgba(0,0,0,.35);' + (opts.force ? 'text-align:center;padding:22px' : ''));
    card.setAttribute('role', 'alert');
    card.appendChild(el('div', 'font-weight:700;font-size:15px;margin-bottom:4px', opts.title));
    if (opts.text) card.appendChild(el('div', 'font-size:13px;line-height:1.4;opacity:.9;margin-bottom:12px', opts.text));
    var row = el('div', 'display:flex;gap:8px;justify-content:' + (opts.force ? 'center' : 'flex-end'));
    if (opts.later) {
      var lb = el('button', 'background:transparent;color:#fff;border:1px solid rgba(255,255,255,.45);border-radius:9px;padding:9px 14px;font-size:13px;font-weight:600;cursor:pointer', 'Later');
      lb.type = 'button'; lb.onclick = function () { hide(); opts.later(); }; row.appendChild(lb);
    }
    if (opts.action) {
      var ab = el('button', 'background:#f5b400;color:#152c58;border:0;border-radius:9px;padding:9px 16px;font-size:13px;font-weight:800;cursor:pointer', opts.action.label);
      ab.type = 'button'; ab.onclick = function () { opts.action.fn(ab); }; row.appendChild(ab);
    }
    if (row.childNodes.length) card.appendChild(row);
    wrap.appendChild(card); document.body.appendChild(wrap); bannerEl = wrap;
    return card;
  }
  function saveFirst() {
    try { var L = window.MASMS_LOCAL; if (L && L.saveNow) return Promise.resolve(L.saveNow()).catch(function () {}); } catch (e) {}
    return Promise.resolve();
  }

  // ---- Android ----
  function fetchServerVersion() {
    var base = (window.MASMS_API_BASE || '').replace(/\/$/, '');
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var t = ctl && setTimeout(function () { ctl.abort(); }, 10000);
    return fetch(base + '/api/app-version', { cache: 'no-store', signal: ctl ? ctl.signal : undefined })
      .then(function (r) { if (t) clearTimeout(t); if (!r.ok) throw new Error('http ' + r.status); return r.json(); });
  }
  function openUrl(url) { try { if (!window.open(url, '_system')) location.href = url; } catch (e) { location.href = url; } }

  // Play updates run by themselves, with no banner: the update downloads in the background while people keep working, and is
  // installed as soon as the app is in the background or nobody is typing. Data is saved to the device first.
  // (Google's own one-line "Update / No thanks" dialog is shown by Play when the download starts; "No thanks" pauses asking for 24 hours.)
  var flexStarted = false, installWaiting = false, installAU = null;
  function whenIdle(fn, needVisible) {   // run fn now if nobody is typing (and, if needed, the app is on screen); otherwise retry every 5 s
    (function tryIt() {
      if ((needVisible && document.hidden) || (!document.hidden && busyTyping())) { setTimeout(tryIt, 5000); return; }
      fn();
    })();
  }
  function startFlexible(AU, info) {
    var ver = info.availableVersionCode || 'play';
    if (flexStarted || snoozed(ver)) return;
    flexStarted = true;
    saveFirst().then(function () { return AU.startFlexibleUpdate(); }).then(function (r) {
      if (r && r.code === 1) { snooze(ver); flexStarted = false; }   // "No thanks" in Google's dialog: ask again tomorrow
    }).catch(function () { flexStarted = false; });                  // retried on the next check
  }
  function installDownloaded(AU) {
    installAU = AU;
    if (installWaiting) return; installWaiting = true;
    // Finished download: install when the app is in the background (Play installs silently then) or when nobody is typing.
    whenIdle(function () {
      installWaiting = false;
      saveFirst().then(function () { return AU.completeFlexibleUpdate(); }).then(function () { installAU = null; }).catch(function () {});
    }, false);
  }
  function listenFlexible(AU) {
    if (flexListener || !AU.addListener) return;
    flexListener = true;
    try { AU.addListener('onFlexibleUpdateStateChange', function (s) { if (s && s.installStatus === 11) installDownloaded(AU); }); } catch (e) {}
  }

  function sideloadFlow(cur, srv) {
    var latest = parseInt(srv.latestVersionCode, 10) || 0, min = parseInt(srv.minVersionCode, 10) || 0;
    var url = srv.downloadUrl || srv.playUrl;
    if (!latest || latest <= cur || !url) return;
    var forced = min > cur;
    if (!forced && snoozed(latest)) return;
    show({
      title: forced ? 'Update required' : 'Update available',
      text: (forced ? 'This version is no longer supported. ' : '') + 'MASMS ' + (srv.latestVersionName || '') + ' is available.' + (srv.notes ? ' ' + srv.notes : ''),
      force: forced, later: forced ? null : function () { snooze(latest); },
      action: { label: 'Download update', fn: function () { openUrl(url); } }
    });
  }

  function checkAndroid() {
    var AU = plug('AppUpdate'), A = plug('App');
    var play = AU && AU.getAppUpdateInfo ? AU.getAppUpdateInfo() : Promise.reject(new Error('no plugin'));
    armInput();
    return play.then(function (info) {
      listenFlexible(AU);
      // installStatus 11 = a flexible update finished downloading (the listener may have missed it while the app was in the background)
      if (info.installStatus === 11) { installDownloaded(AU); return; }
      if (info.updateAvailability === 3) return;   // download already running: the listener reports when it is done
      if (info.updateAvailability !== 2) return;
      var urgent = (info.updatePriority || 0) >= 4 && info.immediateUpdateAllowed;
      if (urgent) { saveFirst().then(function () { return AU.performImmediateUpdate(); }).catch(function () { if (info.flexibleUpdateAllowed) startFlexible(AU, info); }); return; }
      if (info.flexibleUpdateAllowed) startFlexible(AU, info);
      else if (info.immediateUpdateAllowed) whenIdle(function () { saveFirst().then(function () { return AU.performImmediateUpdate(); }).catch(function () {}); }, true);
    }, function () {
      // Not installed from Google Play (APK file, or Play unavailable): compare with the server's published version
      return Promise.all([A && A.getInfo ? A.getInfo() : Promise.reject(new Error('no app plugin')), fetchServerVersion()])
        .then(function (r) { sideloadFlow(parseInt(r[0].build, 10) || 0, r[1]); });
    });
  }

  // ---- Website / installed web app / live-URL app ----
  // A new build is applied by itself: once it has been loaded, the app saves to the device and reloads into it, but only
  // when nobody is typing (a focused field edited in the last TYPING_MS keeps it waiting). At most one automatic reload
  // per RELOAD_GAP, so a misbehaving server can never cause a reload loop; if that guard trips the new version loads on the next open.
  var TYPING_MS = 20000, RELOAD_GAP = 60000, RKEY = 'masmsAutoReload', lastInput = 0, pending = false, pollT = null, inputArmed = false;
  function armInput() {
    if (inputArmed) return; inputArmed = true;
    try { document.addEventListener('input', function () { lastInput = now(); }, true); document.addEventListener('keydown', function () { lastInput = now(); }, true); } catch (e) {}
  }
  function editableFocused() {
    try {
      var a = document.activeElement; if (!a) return false;
      var t = String(a.tagName || '').toUpperCase();
      return t === 'TEXTAREA' || t === 'SELECT' || a.isContentEditable === true ||
        (t === 'INPUT' && !/^(button|submit|reset|checkbox|radio|range|file|image|color)$/i.test(a.type || 'text'));
    } catch (e) { return false; }
  }
  function busyTyping() { return editableFocused() && now() - lastInput < TYPING_MS; }
  function recentlyReloaded() {
    try { var t = parseInt(sessionStorage.getItem(RKEY) || '0', 10); return !!t && now() - t < RELOAD_GAP; } catch (e) { return false; }
  }
  function reloadNow() {
    try { sessionStorage.setItem(RKEY, String(now())); } catch (e) {}
    return saveFirst().then(function () { location.reload(); });
  }
  function applyWhenIdle() {
    if (pending) return; pending = true;
    if (recentlyReloaded()) { pending = false; return; }   // loop guard: the new version simply loads on the next open
    (function tryIt() {
      if (document.hidden || busyTyping()) { pollT = setTimeout(tryIt, 5000); return; }   // wait; a hidden app reloads once it is shown and idle
      pending = false; reloadNow();
    })();
  }
  var swArmed = false;
  function armSW() {
    if (swArmed || !('serviceWorker' in navigator)) return;
    swArmed = true; armInput();
    var had = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (!had) { had = true; return; }   // first install is not an update
      applyWhenIdle();
    });
  }
  // The live site publishes /version.json (its build id, never cached). If it differs from the build this page was loaded from, a newer
  // version is live: ask the service worker to fetch it and apply it by itself when nobody is typing. This works with or without a
  // service worker, and the tiny file means the check costs almost no data.
  function checkVersion() {
    if (typeof fetch !== 'function' || !window.MASMS_BUILD) return Promise.resolve(false);
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var t = ctl && setTimeout(function () { ctl.abort(); }, 8000);
    return fetch('/version.json?t=' + now(), { cache: 'no-store', signal: ctl ? ctl.signal : undefined })
      .then(function (r) { if (t) clearTimeout(t); return r.ok ? r.json() : null; })
      .then(function (v) { return !!(v && v.build && v.build !== window.MASMS_BUILD); })
      .catch(function () { if (t) clearTimeout(t); return false; });
  }
  function checkWeb() {
    var hasSW = 'serviceWorker' in navigator;
    if (hasSW) armSW();
    return checkVersion().then(function (newer) {
      var upd = hasSW ? navigator.serviceWorker.getRegistration().then(function (reg) { return reg && reg.update(); }).catch(function () {}) : Promise.resolve();
      return upd.then(function () { if (newer) applyWhenIdle(); });
    });
  }

  // ---- scheduling ----
  var lastWeb = 0;
  function checkWebThrottled(force) {
    if (!force && now() - lastWeb < WEB_GAP) return Promise.resolve();
    lastWeb = now();
    return Promise.resolve(checkWeb()).catch(function () {});
  }
  function check(force) {
    if (running || (!force && now() - lastCheck < (isNative() ? MIN_GAP : WEB_GAP))) return Promise.resolve();
    if (navigator.onLine === false) return Promise.resolve();
    running = true; lastCheck = now();
    var p;
    try { p = isNative() ? checkAndroid() : checkWebThrottled(true); } catch (e) { p = Promise.resolve(); }
    if (isNative()) checkWebThrottled(false);   // live-URL Android app is the website: it also checks the live build id
    return Promise.resolve(p).catch(function () {}).then(function () { running = false; });
  }

  window.MASMS_UPDATE = { check: function () { return check(true); }, version: 1 };
  armSW();
  setTimeout(function () { check(true); }, START_DELAY);
  setInterval(function () { check(true); }, isNative() ? EVERY : WEB_EVERY);
  if (isNative()) setInterval(function () { checkWebThrottled(true); }, WEB_EVERY);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) check(false); else if (installAU) installDownloaded(installAU); });
  window.addEventListener('online', function () { check(false); });
  // Android: "resume" fires when the app returns from the background (visibilitychange covers most devices, this is the safety net)
  try { var A = plug('App'); if (A && A.addListener) A.addListener('resume', function () { check(false); }); } catch (e) {}
})();
