/* MASMS online-only sign-in ("lenient" mode).
   - Signing in (password or fingerprint) needs a working internet connection and a connection to the person's school. Nobody is
     asked to sign in to the cloud: the first time on a device the server finds the school that holds the typed staff details and
     connects the device to it by itself (POST /api/staff/login); the device then stays connected. (The System Developer's device is linked the same way, by the server, via POST /api/sysdev/connect.) So the
     user list is current (removed/suspended people can't get in) and this device is set up to upload its work.
   - ONLINE ONLY: nothing is entered or saved while the phone is offline. The moment the connection drops, a full-screen
     "No internet access" notice covers the app (no typing, no saving, nothing is kept on the phone) and it lifts by itself
     when the connection returns. The server holds the only copy of the school's data.
   - Every 15 seconds the app checks in with the server. A successful check renews the session. If the phone stays
     offline for more than OFFLINE_LIMIT_MIN the person is signed out and must connect to sign in again. A rejected cloud sign-in
     (user removed / school suspended) signs them out at the next check.
   Only active where cloud-sync.js is present (the hosted site and the Android app), not the single-file offline build. */
(function(){
  var OFFLINE_LIMIT_MIN = 30, CHECK_MS = 15000, PING_TIMEOUT = 10000, STAMP_KEY = 'masmsOnlineAt', TOKEN_KEY = 'masmsCloudToken';
  var API = (window.MASMS_API_BASE || '') + '/api';
  // How much longer than on a fast 4G line to wait: 1 on a good network, up to 4 on 2G / a weak signal (see cloud-sync.js).
  function nf(){ try{ return (window.MASMS_NETF && window.MASMS_NETF.factor()) || 1; }catch(e){ return 1; } }
  function slowNet(){ try{ if(window.MASMS_NETF) window.MASMS_NETF.slow(); }catch(e){} }
  function lsGet(k){ try{ return localStorage.getItem(k); }catch(e){ return null; } }
  function lsSet(k, v){ try{ localStorage.setItem(k, v); }catch(e){} }
  function active(){ return !!window.MASMS_CLOUD; }

  // The app is installed with no server address (built without API_BASE): its own built-in web server would answer every
  // /api request with the app's own page and a 200 "OK", which must never count as the internet.
  function unlinked(){
    try{
      var h = location.hostname;
      return !window.MASMS_API_BASE && !!window.Capacitor && (h === 'localhost' || h === '127.0.0.1');
    }catch(e){ return false; }
  }
  // 'ok' = the real MASMS server answered (and accepted the cloud sign-in, when one exists); 'offline' = no answer, or an answer
  // that is not the MASMS server's (an HTML page, a captive portal, the app's own files); 'rejected' = server says this sign-in is no longer valid
  // A server that has been idle (Vercel cold start + database connection) can need 8+ seconds to answer its first request. One slow answer
  // must not read as "no internet": an 'offline' result is asked once more before it is believed.
  function ping(){
    return pingOnce().then(function(st){
      if(st!=='slow') return st;
      return new Promise(function(res){ setTimeout(res,800); }).then(pingOnce).then(function(s2){ return s2==='slow'?'offline':s2; });
    });
  }
  // Why the last server check failed: 'net' (no connection), 'timeout' (no answer in time), 'http' (the server answered with an error),
  // 'notmasms' (an answer that is not the MASMS server's). The sign-in page uses it to say what is really wrong instead of always
  // claiming there is no internet when the phone is online and the server is the one with the problem.
  var why = { kind: '', status: 0 };
  function offlineMsg(){
    if(why.kind === 'http' && why.status >= 500) return 'Your internet is working, but the MASMS server has a problem (server error ' + why.status + ', code: http' + why.status + '). Wait a minute and try again. If it keeps happening, the System Developer must check the server settings on the host (MONGODB_URI, JWT_SECRET, SYSDEV_USERNAME and SYSDEV_PASSWORD).';
    if(why.kind === 'http') return 'Your internet is working, but the MASMS server address did not answer correctly (code: http' + why.status + '). Check that the app points to the right MASMS site.';
    if(why.kind === 'notmasms') return 'No internet connection to the MASMS server: the address answered with something that is not MASMS. If you use public Wi-Fi, open its sign-in page first; otherwise check that the app points to the right MASMS site.';
    if(why.kind === 'timeout') return 'The MASMS server did not answer in time. Other websites may open normally because only this address is not getting through on this network. Tap Log In again; if it keeps failing, switch between Wi-Fi and mobile data (or try another SIM). (code: timeout)';
    return 'No internet connection to the MASMS server. Check that mobile data or Wi-Fi is on. If other websites open but MASMS does not, your network provider (for example Airtel) may be blocking or slowing this address: try another network, or ask the school to use its own domain name for MASMS. (code: ' + (why.kind || 'net') + ')';
  }
  // fetch that gives up after `ms` (a server that never answers must not leave the sign-in button dead)
  function fetchT(url, opts, ms){
    // one attempt, scaled to the network; a sign-in request is safe to send again, so a dropped or timed-out attempt is retried once
    function once(){
      var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null, timer = null;
      var o = {}; for(var k in opts) o[k] = opts[k]; if(ctl) o.signal = ctl.signal;
      var kill = new Promise(function(_, rej){ timer = setTimeout(function(){ why = { kind: 'timeout', status: 0 }; slowNet(); if(ctl) ctl.abort(); rej(new Error('timeout')); }, (ms || 15000) * nf()); });
      var req = fetch(url, o).then(function(r){ return r; }, function(e){ if(why.kind !== 'timeout') why = { kind: 'net', status: 0 }; throw e; });
      return Promise.race([req, kill]).then(function(r){ clearTimeout(timer); return r; }, function(e){ clearTimeout(timer); throw e; });
    }
    return once().then(null, function(){ return new Promise(function(r){ setTimeout(r, 600); }).then(once); });
  }
  // After a sign-in request ran out of time, one quick plain GET tells whether the server is reachable at all from this network.
  function probe(){
    var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null, t = setTimeout(function(){ if(ctl) ctl.abort(); }, 6000);
    return fetch(API + '/auth/status?p=' + Date.now(), ctl ? { signal: ctl.signal, cache: 'no-store' } : { cache: 'no-store' })
      .then(function(r){ clearTimeout(t); return 'GET ok ' + r.status; }, function(){ clearTimeout(t); return 'GET failed'; });
  }
  function failNet(f){
    if(why.kind === 'timeout' || why.kind === 'net'){ var m = offlineMsg(); probe().then(function(x){ f(m.replace(/\)$/, ', ' + x + ')')); }); }
    else f(offlineMsg());
  }
  function pingOnce(){
    if(unlinked()) return Promise.resolve('offline');
    // navigator.onLine is NOT trusted: Firefox and Edge report false on VPNs, some Wi-Fi/proxy set-ups and Windows "limited
    // connectivity" even when the server is reachable, which used to block every sign-in. The real request below decides.
    var token = lsGet(TOKEN_KEY), ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = setTimeout(function(){ why = { kind: 'timeout', status: 0 }; if(ctl) ctl.abort(); }, PING_TIMEOUT * nf());
    var opts = { cache: 'no-store', headers: token ? { Authorization: 'Bearer ' + token } : {} };
    if(ctl) opts.signal = ctl.signal;
    return fetch(API + (token ? '/auth/me' : '/auth/status'), opts).then(function(r){
      if(r.status === 401 || r.status === 403){ clearTimeout(timer); return 'rejected'; }
      if(!r.ok){ clearTimeout(timer); why = { kind: 'http', status: r.status }; return (r.status===502||r.status===503||r.status===504)?'slow':'offline'; }
      return r.json().then(function(j){
        clearTimeout(timer);
        var real = j && typeof j === 'object' && (token ? typeof j.username === 'string' : typeof j.needsSetup === 'boolean');
        if(real && token && typeof j.token === 'string'){   // the server renewed this device's cloud sign-in: keep it
          lsSet(TOKEN_KEY, j.token);
          try{ if(window.MASMS_CLOUD && MASMS_CLOUD.setToken) MASMS_CLOUD.setToken(j.token); }catch(e){}
        }
        if(!real) why = { kind: 'notmasms', status: r.status };
        return real ? 'ok' : 'offline';
      }, function(){ clearTimeout(timer); why = { kind: 'notmasms', status: r.status }; return 'offline'; });
    }).catch(function(){ clearTimeout(timer); if(why.kind !== 'timeout') why = { kind: 'net', status: 0 }; return 'slow'; });
  }
  function stamp(){ lsSet(STAMP_KEY, String(Date.now())); }

  function say(msg){
    try{ loginError = msg; renderLoginPage(); }catch(e){ alert(msg); }
  }

  // Learners and parents sign in on their own phones, which hold no school data and have no cloud account: the server checks
  // them (POST /api/portal/login) and only ever gives them a token for that one learner. So when this device has no cloud
  // sign-in, let the sign-in through if the server accepts the typed details as a learner or parent. (409 = several schools
  // share the admission number; the login page then shows the server's hint.) Staff details are not accepted there.
  var lastLearnerStatus = 0;   // what the server answered to the learner/parent check (0 = no answer), shown in the failure message
  function learnerAccepted(){
    var u = document.getElementById('login_username'), p = document.getElementById('login_password');
    var user = u && u.value.trim(), pass = p && p.value.trim();
    if(!user || !pass) return Promise.resolve(false);
    return fetchT(API + '/portal/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: user, password: pass }) }, 15000)
      .then(function(r){
        lastLearnerStatus = r.status;
        if(r.status !== 200 && r.status !== 409) return false;
        return r.json().then(function(j){ return !!j && typeof j === 'object' && (r.status === 200 ? typeof j.token === 'string' : typeof j.error === 'string'); }, function(){ return false; });
      }, function(){ lastLearnerStatus = 0; return false; });
  }

  // Ask the server whether the typed details are a staff account in some school. 200 gives this device that school's token.
  // The body of a sign-in answer as an object. A server error (5xx) or a page that is not the server's JSON is reported as such instead of
  // being read as "wrong password" (it ends in offlineMsg()).
  function bodyOf(r){
    return r.json().then(function(j){
      if(r.status >= 500 && r.status !== 501){ why = { kind: 'http', status: r.status }; throw new Error('http'); }
      return (j && typeof j === 'object') ? j : {};
    }, function(){
      if(r.status === 400 || r.status === 401 || r.status === 403 || r.status === 409 || r.status === 429) return {};   // a normal refusal that came without a JSON body
      why = r.status === 200 ? { kind: 'notmasms', status: r.status } : { kind: 'http', status: r.status };
      throw new Error('body');
    });
  }
  function staffConnect(){
    var u = document.getElementById('login_username'), p = document.getElementById('login_password');
    var user = u && u.value.trim(), pass = p && p.value.trim();
    if(!user || !pass) return Promise.resolve({ status: 400 });
    return fetchT(API + '/staff/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: user, password: pass }) }, 15000)
      .then(function(r){
        return bodyOf(r).then(function(j){
          return { status: r.status, token: (r.status === 200 && typeof j.token === 'string') ? j.token : null, error: typeof j.error === 'string' ? j.error : '', tenant: (j.user && typeof j.user.tenant === 'string') ? j.user.tenant : '' };
        });
      });
  }

  // System Developer: the server checks the typed details and connects this device to the platform account by itself (POST /api/sysdev/connect).
  function sysdevConnect(user, pass){
    return fetchT(API + '/sysdev/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: user, password: pass }) }, 15000)
      .then(function(r){
        return bodyOf(r).then(function(j){
          return { status: r.status, token: (r.status === 200 && typeof j.token === 'string') ? j.token : null, error: typeof j.error === 'string' ? j.error : '' };
        });
      });
  }

  function typedSysDev(){
    try{
      var u = document.getElementById('login_username'), p = document.getElementById('login_password');
      return !!u && !!p && u.value.trim().toLowerCase() === SYSDEV_USERNAME.toLowerCase() && p.value.trim() === SYSDEV_PASSWORD;
    }catch(e){ return false; }
  }

  // What to do with the server's answer to the typed staff details. signedIn = this device already holds a school's cloud sign-in.
  // The server decides: a device that is already connected is no longer let in just because ITS OWN copy of the data knows the person.
  function staffAnswer(r, fail, go, signedIn){
    var c = window.MASMS_CLOUD;
    if(r.token){
      // same school as this device is already connected to: just keep the renewed token (no restart of the sync)
      if(signedIn && c.tenant && r.tenant && c.tenant() === r.tenant){ if(c.setToken) c.setToken(r.token); endCheck(); stamp(); go(); return; }
      if(c.connect){
        var tu = document.getElementById('login_username').value, tp = document.getElementById('login_password').value;
        return c.connect(r.token).then(function(){
          var u1 = document.getElementById('login_username'), p1 = document.getElementById('login_password');
          if(u1) u1.value = tu; if(p1) p1.value = tp;
          endCheck(); stamp(); go();
        }, function(){ fail('Connected to the MASMS server, but loading the school data failed. Tap Log In to try again.'); });
      }
    }
    if(r.status === 400) return fail('Enter your username and password. (A fingerprint works once this device has signed in with a password.)');
    if((r.status === 409 || r.status === 403) && r.error) return fail(r.error);
    // A sales agent (kept in the System Developer's roster, not in a school): the server checks the details and sends the agent's own data.
    var agentP = (role() !== 'staff' && window.MASMS_AGENT && MASMS_AGENT.login && r.status !== 429) ? (function(){ var u2 = document.getElementById('login_username'), p2 = document.getElementById('login_password'); return MASMS_AGENT.login(u2 ? u2.value.trim() : '', p2 ? p2.value.trim() : ''); })() : Promise.resolve({ ok: false });
    return agentP.then(function(ag){
      if(ag && ag.ok){ endCheck(); stamp(); go(); return; }
      if(ag && ag.status === 409 && ag.error) return fail(ag.error);
      return (role() ? Promise.resolve(false) : learnerAccepted()).then(function(ok){
        if(ok){ endCheck(); go(); return; }
        if(r.status === 429 || lastLearnerStatus === 429) return fail('Too many sign-in attempts from this network. Wait about 15 minutes and try again.');
        var code = ' [staff ' + (r.status || '?') + ', learner ' + lastLearnerStatus + ']';
        // Sales agents are kept only in the System Developer's platform data, which a school phone does not hold, so the server cannot
        // check them. Say that instead of "incorrect password" when the typed name looks like an agent's (name@maestro).
        try{ var typed = (document.getElementById('login_username').value || '').trim().toLowerCase();
          if(/@maestro$/.test(typed)) return fail('Incorrect username or password for a sales agent account. Use the phone number or your name followed by @maestro, with your password (the welcome password if you have not chosen one). If it still fails, ask the System Developer to check that your account is Active.' + code); }catch(e){}
        if(signedIn) return fail('The school\'s server does not have these sign-in details. The server holds the school\'s main data, so every device signs in against it. This device has just tried to send its latest data: wait until the cloud shows "saved", then try again. If it still fails, check the user name and password with the school administrator.' + code);
        fail('Incorrect username or password. If your details are right, your school\'s records may not have reached the server yet: ask the school to open MASMS online and wait until the cloud shows "saved".' + code);
      });
    });
  }

  // The card tapped on the sign-in page ('learner', 'staff', 'sysadmin'), or '' when none was tapped. An account must belong to
  // the tapped card (loginRoleGate), so only that kind of account is worth asking the server about.
  function role(){ try{ return loginRole || ''; }catch(e){ return ''; } }

  // Run `go` only when the server can be reached and the cloud sign-in is valid; otherwise explain and stay on the login page.
  // ---- Location before sign-in ----
  // The Login Monitor shows where every login came from, so the phone's location must be on before anyone signs in. The permission prompt
  // appears as soon as the person taps the user name / password box (so the answer is ready by the time they press Log In), and again on
  // Log In if it was not answered. A device that cannot give its location cannot sign in. Set window.MASMS_REQUIRE_LOCATION = false to switch this off.
  var locCache = null, locBusy = null;
  var LOC_OK_KEY = 'masmsLocOk', LOC_WAIT = 1000;   // a phone that has given its location before waits this long at most
  function locKnown(){ try{ return localStorage.getItem(LOC_OK_KEY) === '1'; }catch(e){ return false; } }
  function locRemember(ok){ try{ if(ok) localStorage.setItem(LOC_OK_KEY, '1'); else localStorage.removeItem(LOC_OK_KEY); }catch(e){} }
  function locMsg(kind){
    if(kind === 'denied') return 'Location is turned off for MASMS, and it must be on to log in. Open your phone Settings > Apps > MASMS > Permissions > Location > Allow, then come back and tap Log In. (In a web browser: tap the lock icon next to the address > Permissions > Location > Allow.)';
    if(kind === 'timeout') return 'MASMS could not find your location in time. Make sure Location is switched on, move near a window or outside, and tap Log In again.';
    return 'Your phone\'s Location (GPS) is switched off or unavailable. Pull down the top menu of your phone, turn Location on, then tap Log In again.';
  }
  function getLoc(){
    if(window.MASMS_REQUIRE_LOCATION === false) return Promise.resolve({ ok: true, skipped: true });
    if(typeof navigator === 'undefined' || !navigator.geolocation) return Promise.resolve({ ok: false, kind: 'unavailable' });
    // one request at a time: tapping the two boxes and Log In all share the same answer
    if(locBusy) return locBusy;
    var p = new Promise(function(res){
      var done = false, t = null;
      function fin(v){ if(done) return; done = true; clearTimeout(t); res(v); }
      t = setTimeout(function(){ fin({ ok: false, kind: 'timeout' }); }, 10000);
      try{
        navigator.geolocation.getCurrentPosition(function(p){
          locCache = { ok: true, lat: Math.round(p.coords.latitude * 1e5) / 1e5, lng: Math.round(p.coords.longitude * 1e5) / 1e5, acc: Math.round(p.coords.accuracy || 0), at: Date.now() };
          window.MASMS_LAST_GPS = locCache; locRemember(true);
          // a sign-in that did not wait for this gets its place added to the Login Monitor now
          try{ if(window.masmsGpsArrived) window.masmsGpsArrived(locCache); }catch(x){}
          fin(locCache);
        }, function(e){ if(e && e.code === 1) locRemember(false); fin({ ok: false, kind: (e && e.code === 1) ? 'denied' : (e && e.code === 3) ? 'timeout' : 'unavailable' }); },
        { enableHighAccuracy: false, timeout: 7500, maximumAge: 120000 });   // a fix from the last 2 minutes answers at once
      }catch(e){ fin({ ok: false, kind: 'unavailable' }); }
    });
    locBusy = p;
    p.then(function(){ if(locBusy === p) locBusy = null; });
    return p;
  }
  try{
    document.addEventListener('focusin', function(e){
      var id = e && e.target && e.target.id;
      if((id === 'login_username' || id === 'login_password') && active()) getLoc();
    }, true);
  }catch(e){}

  // A box that tells the person how to turn location on, and checks again when they have.
  function locPrompt(kind){
    var old = document.getElementById('masms_loc'); if(old) old.remove();
    var box = document.createElement('div'); box.id = 'masms_loc';
    box.setAttribute('style', 'position:fixed;inset:0;z-index:2147483000;background:rgba(15,23,42,.65);display:flex;align-items:center;justify-content:center;padding:16px');
    box.innerHTML = '<div style="background:#fff;color:#0f172a;border-radius:14px;padding:20px;max-width:360px;width:100%;font:14px/1.5 sans-serif">' +
      '<h3 style="margin:0 0 8px;font-size:18px">Turn on location to log in</h3><p id="masms_loc_msg" style="margin:0 0 14px"></p>' +
      '<button type="button" id="masms_loc_go" style="width:100%;padding:11px;border:0;border-radius:8px;background:#1D4ED8;color:#fff;font-weight:700">Turn on location</button>' +
      '<button type="button" id="masms_loc_no" style="width:100%;padding:9px;margin-top:8px;border:0;background:none;color:#475569">Cancel</button></div>';
    document.body.appendChild(box);
    var msg = box.querySelector('#masms_loc_msg'), btn = box.querySelector('#masms_loc_go');
    msg.textContent = locMsg(kind);
    box.querySelector('#masms_loc_no').onclick = function(){ box.remove(); };
    btn.onclick = function(){
      btn.disabled = true; btn.textContent = 'Checking…';
      getLoc().then(function(l){
        if(!l.ok){ btn.disabled = false; btn.textContent = 'Turn on location'; msg.textContent = locMsg(l.kind); return; }
        box.remove();
        var u = document.getElementById('login_username'), p = document.getElementById('login_password'), b = loginBtn();
        if(u && u.value && p && p.value && b) b.click();
      });
    };
  }

  var checking = false, gen = 0, busyT = [], dog = null, btnHtml = null;
  // The Log In button shows that something is happening (it used to look dead for up to 30 s while a slow server answered) and says
  // so when the server is slow. endCheck() puts it back; it runs whenever a sign-in attempt finishes, passes or fails.
  function loginBtn(){ try{ return document.querySelector('button.nl-submit'); }catch(e){ return null; } }
  function btnText(t){ var b = loginBtn(); if(!b) return; if(btnHtml === null) btnHtml = b.innerHTML; b.disabled = true; b.textContent = t; }
  function beginCheck(){
    checking = true; gen++;
    try{ var oe = document.querySelector('.login-error-banner'); if(oe) oe.style.display = 'none'; }catch(e){}
    btnText('Signing in…');
    busyT.push(setTimeout(function(){ if(checking) btnText('Contacting the server…'); }, 3000));
    busyT.push(setTimeout(function(){ if(checking) btnText('Still trying…'); }, 12000));
    var mine = gen;
    dog = setTimeout(function(){ if(checking && mine === gen){ gen++; endCheck(); say('Signing in is taking too long: the MASMS server is not answering on this network. Switch between Wi-Fi and mobile data and tap Log In again. (code: timeout)'); } }, 70000 * Math.max(nf(), 1.5));
  }
  function endCheck(){
    checking = false; busyT.forEach(clearTimeout); busyT = []; clearTimeout(dog); dog = null;
    var b = loginBtn(); if(b){ b.disabled = false; if(btnHtml !== null) b.innerHTML = btnHtml; } btnHtml = null;
  }
  function gate(go0){
    if(!active()) return go0();
    if(checking) return;
    beginCheck();
    var myGen = gen;
    // Location is asked at once, alongside the network steps. A refusal or a switched-off GPS stops the attempt straight away.
    var locP = getLoc(), locNow = null;
    locP.then(function(l){
      locNow = l;
      if(!l.ok && l.kind !== 'timeout' && checking && myGen === gen){ gen++; endCheck(); locPrompt(l.kind); }
    });
    // an attempt the watchdog gave up on must not open the sign-in later; and nobody signs in without the location answer
    var go = function(){
      if(myGen !== gen) return;
      var a = arguments;
      function after(l){ if(myGen !== gen) return; endCheck(); if(!l.ok && !(l.kind === 'timeout' && locKnown())){ locPrompt(l.kind); return; } go0.apply(null, a); }
      if(locNow) return after(locNow);
      checking = true; btnText('Waiting for location…');
      // a phone that has worked before is not kept waiting for a slow GPS: it logs in and the location is added when it arrives
      var answered = false, once = function(l){ if(answered) return; answered = true; after(l); };
      locP.then(once);
      if(locKnown()) setTimeout(function(){ once({ ok: false, kind: 'timeout' }); }, LOC_WAIT);
    };
    // Learner / Student-Parents card: one request. No server ping, data sync, staff check or agent check first.
    if(role() === 'learner' && !unlinked()){
      learnerAccepted().then(function(ok){
        if(myGen !== gen) return;
        if(ok){ go(); return; }
        var fail = function(msg){ endCheck(); say(msg); };
        if(lastLearnerStatus === 429) return fail('Too many sign-in attempts from this network. Wait about 15 minutes and try again.');
        if(lastLearnerStatus === 0 || lastLearnerStatus >= 500){
          if(lastLearnerStatus) why = { kind: 'http', status: lastLearnerStatus };
          return failNet(fail);
        }
        fail('Incorrect user name or password. Staff should tap the Teacher & Staff card.');
      });
      return;
    }
    // A device that is not connected to a school yet already knows what comes next (connect it), so the separate "is the server up?"
    // round trip is skipped: the connect request itself fails with the right message if the server cannot be reached.
    var cc = window.MASMS_CLOUD, firstTime = !unlinked() && !!cc && !!cc.signedIn && !cc.signedIn();
    // A connected device asks the server to confirm the typed details AT THE SAME TIME as the reachability check and the sync.
    var spec = null;
    if(!firstTime && !unlinked() && cc && cc.signedIn && cc.signedIn() && !typedSysDev() && !(cc.isPlatform && cc.isPlatform())){
      var su = document.getElementById('login_username'), sp = document.getElementById('login_password');
      if(role() !== 'sysadmin' && su && sp && su.value.trim() && sp.value.trim()){ spec = staffConnect(); spec.catch(function(){}); }
    }
    (firstTime ? Promise.resolve('rejected') : ping()).then(function(st){
      if(myGen !== gen) return;
      if(st === 'offline'){ endCheck(); say(unlinked() ? 'This app is not linked to the MASMS server yet. Open the MASMS website on this phone and tap "Open it and connect to this school server", or install the latest app.' : offlineMsg()); return; }
      var c = window.MASMS_CLOUD;
      if(st === 'rejected' || !c.signedIn()){
        // This device is not connected to a school yet. Nobody is asked to sign in to the cloud: the server finds the school that
        // holds the typed staff details and connects the device to it by itself, then the normal sign-in carries on. (The System
        // Developer, whose details are not in any school, makes the one-time platform connection instead.)
        var fail = function(msg){ endCheck(); say(msg); };
        if(typedSysDev() && c.connect){
          var u0 = document.getElementById('login_username'), p0 = document.getElementById('login_password'), tu0 = u0.value, tp0 = p0.value;
          // The System Developer's device links itself: the server checks the typed details (no cloud username/password is asked for).
          return sysdevConnect(tu0.trim(), tp0.trim()).then(function(r){
            if(r.token){
              return c.connect(r.token).then(function(){
                var u1 = document.getElementById('login_username'), p1 = document.getElementById('login_password');
                if(u1) u1.value = tu0; if(p1) p1.value = tp0;
                endCheck(); stamp(); go();
              }, function(){ fail('Connected to the MASMS server, but loading the school data failed. Tap Log In to try again.'); });
            }
            if(r.status === 429) return fail('Too many sign-in attempts from this network. Wait about 15 minutes and try again.');
            if(r.status === 501) return fail(r.error || 'This server is not set up to connect the System Developer automatically.');
            return fail(r.error || 'Could not connect this device to the MASMS server. Check the connection and try again.');
          }, function(e){ failNet(fail); });
        }
        // System Admin card (a sales agent; the developer was handled above): no school staff search.
        if(role() === 'sysadmin') return staffAnswer({ status: 401 }, fail, go, false);
        staffConnect().then(function(r){ return staffAnswer(r, fail, go, false); }, function(e){ failNet(fail); });
        return;
      }
      // Server-first. This device already holds a school's cloud sign-in. First send this device's latest changes and load the server's
      // newest data (max ~8s), then have the SERVER confirm the typed details, exactly as on a device that has never signed in. A person
      // known only to this device's own copy of the data is no longer let in. The platform owner's device and the System Developer's own
      // sign-in are not school accounts, so they carry on as before.
      var done = false, proceed = function(){ if(done) return; done = true; endCheck(); stamp(); go(); };
      var skipVerify = false; try{
        var tu0 = document.getElementById('login_username'), tp0 = document.getElementById('login_password');
        var typedNothing = !(tu0 && tu0.value.trim() && tp0 && tp0.value.trim());   // fingerprint sign-in: no password was typed, so there is nothing for the server to check
        skipVerify = typedSysDev() || typedNothing || !!(c.isPlatform && c.isPlatform());
      }catch(e){}
      var fail2 = function(msg){ endCheck(); say(msg); };
      var synced = Promise.resolve().then(function(){ return c.syncNow(); }).then(function(){}, function(){});
      var limit = new Promise(function(res){ setTimeout(res, 3000 * nf()); });
      var syncDone = Promise.race([synced, limit]);
      if(skipVerify){ syncDone.then(proceed); return; }
      // The server's answer (already on its way) is used when it accepts the details. Only when it refuses, the sync is awaited and the
      // server asked again, so a person added a moment ago on this device and not yet uploaded is still found.
      if(role() === 'sysadmin'){ syncDone.then(function(){ return staffAnswer({ status: 401 }, fail2, proceed, true); }); return; }
      var first = spec || staffConnect();
      first.then(function(r){ return r && r.token ? r : syncDone.then(function(){ return staffConnect(); }); })
        .then(function(r){ var ok = r && r.token; return (ok ? syncDone : Promise.resolve()).then(function(){ return staffAnswer(r, fail2, proceed, true); }); },
          function(e){ failNet(fail2); });
    });
  }

  // Fingerprint sign-in: the sensor prompt must open AT ONCE. The online check (server reachable, school connected, data synced: up to
  // ~8 s) starts at the same moment and runs while the person touches the sensor; the app signs in only when both have passed.
  // If the check fails it shows its own message and the sign-in never completes.
  var pendingFp = null;
  function wrapFp(){
    var orig = window.fpSignIn;
    if(typeof orig !== 'function' || orig.__onlineGate) return;
    var fn = function(){
      if(!active()) return orig.apply(this, arguments);
      var res; window.MASMS_FP_GATE = new Promise(function(r){ res = r; });
      pendingFp = res;   // a newer tap replaces an older one that never finished
      gate(function(){ var r = pendingFp; pendingFp = null; if(r) r(); });
      return orig.apply(this, arguments);
    };
    fn.__onlineGate = true;
    window.fpSignIn = fn;
  }
  function wrap(name){
    var orig = window[name];
    if(typeof orig !== 'function' || orig.__onlineGate) return;
    var fn = function(){
      var self = this, args = arguments;
      if(!active()) return orig.apply(self, args);
      if(args[0] && args[0].preventDefault) args[0].preventDefault();
      gate(function(){ orig.apply(self, args); });
    };
    fn.__onlineGate = true;
    window[name] = fn;
  }

  // ---- No printing or downloading while offline ----
  // A class list, report, mark sheet or backup is made from data that may be out of date when the server cannot be reached,
  // so while a signed-in person is offline every print and download is stopped with one message. "Offline" is what the real
  // server check (check() below, every 15 s and when the connection changes) last found, never navigator.onLine alone.
  var offlineNow = false, noteT = null;
  function blocked(){ return active() && signedInStaff() && offlineNow; }
  function notice(){
    try{
      var t = document.getElementById('masmsOfflineNote');
      if(!t){
        t = document.createElement('div'); t.id = 'masmsOfflineNote'; t.setAttribute('role', 'alert');
        t.style.cssText = 'position:fixed;left:50%;bottom:80px;transform:translateX(-50%);background:#b91c1c;color:#fff;padding:10px 16px;font:600 13px/1.35 Inter,sans-serif;z-index:2147483647;max-width:88vw;text-align:center;box-shadow:0 4px 16px rgba(0,0,0,.35);border-radius:8px';
        t.textContent = 'No internet access. Connect to internet and try again.';
        document.body.appendChild(t);
      }
      t.style.display = 'block';
      clearTimeout(noteT); noteT = setTimeout(function(){ t.style.display = 'none'; }, 3500);
    }catch(e){ try{ alert('No internet access. Connect to internet and try again.'); }catch(e2){} }
  }
  function isDownloadLink(a){ return !!(a && a.hasAttribute && a.hasAttribute('download')); }
  function installOfflineGuards(){
    var origPrint = window.print;
    window.print = function(){ if(blocked()){ notice(); return; } return origPrint.apply(this, arguments); };
    window.masmsGuardPrint = function(w){ if(blocked()){ notice(); return; } return w.print(); };   // used by the app's print-frame code
    var origOpen = window.open;
    window.open = function(url){
      var u = String(url == null ? '' : url);
      if(blocked() && (!u || /^(about:blank|blob:|data:)/i.test(u))){   // the app opens blank/blob windows to print or save documents
        notice();
        return { closed: false, focus: function(){}, close: function(){}, print: function(){}, document: { write: function(){}, writeln: function(){}, close: function(){}, open: function(){} } };
      }
      return origOpen.apply(window, arguments);
    };
    var origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function(){
      if(blocked() && isDownloadLink(this)){ notice(); return; }
      return origClick.apply(this, arguments);
    };
    var origDispatch = HTMLAnchorElement.prototype.dispatchEvent;
    HTMLAnchorElement.prototype.dispatchEvent = function(ev){
      if(ev && ev.type === 'click' && blocked() && isDownloadLink(this)){ notice(); return true; }
      return origDispatch.apply(this, arguments);
    };
    window.addEventListener('click', function(e){
      var a = e.target && e.target.closest ? e.target.closest('a[download]') : null;
      if(a && blocked()){ e.preventDefault(); e.stopImmediatePropagation(); notice(); }
    }, true);
    if(navigator.share){
      var origShare = navigator.share.bind(navigator);
      navigator.share = function(d){
        if(blocked() && d && d.files){ notice(); return Promise.resolve(); }
        return origShare(d);
      };
    }
  }
  installOfflineGuards();

  // ---- full-screen "No internet" block while signed in (online-only: nothing can be entered or saved offline) ----
  var bar = null;
  function showBar(on){
    if(!bar){
      bar = document.createElement('div');
      bar.setAttribute('role','alert');
      bar.style.cssText = 'display:none;position:fixed;inset:0;z-index:2147483300;background:rgba(10,20,40,.88);align-items:center;justify-content:center;padding:16px;font-family:Inter,sans-serif';
      bar.innerHTML = '<div style="background:#fff;color:#152c58;border-radius:14px;padding:22px;width:360px;max-width:100%;display:grid;gap:10px;text-align:center">' +
        '<b style="font-size:17px">No internet access</b>' +
        '<div style="font-size:14px;line-height:1.5">MASMS works online only. Nothing can be entered or saved while you are offline, and nothing is kept on this phone. Connect to the internet to continue.</div>' +
        '<div style="font-size:12px;color:#5d6779">This screen closes by itself when you are back online.</div></div>';
      document.body.appendChild(bar);
    }
    if(on){ try{ if(document.activeElement && document.activeElement.blur) document.activeElement.blur(); }catch(e){} }   // no typing behind the notice
    bar.style.display = on ? 'flex' : 'none';
  }

  function signedInStaff(){ try{ return !!isLoggedIn; }catch(e){ return false; } }

  function check(){
    if(!active() || !signedInStaff()) { offlineNow = false; showBar(false); return; }
    ping().then(function(st){
      if(!signedInStaff()){ offlineNow = false; return; }
      offlineNow = (st !== 'ok' && st !== 'rejected');
      if(st === 'ok'){ stamp(); showBar(false); return; }
      if(st === 'rejected'){
        showBar(false);
        try{ logout(); }catch(e){}
        say('Your sign-in is no longer valid (account removed or school suspended). Sign in again when online.');
        return;
      }
      showBar(true);   // offline: the app is blocked until the connection returns (nothing is saved on the phone)
      var last = parseInt(lsGet(STAMP_KEY) || '0', 10);
      if(!last){ stamp(); return; }
      if(Date.now() - last > OFFLINE_LIMIT_MIN * 60 * 1000){
        showBar(false);
        try{ logout(); }catch(e){}
        say('You were offline for more than ' + OFFLINE_LIMIT_MIN + ' minutes, so you were signed out. Connect to the internet to sign in again.');
      }
    });
  }

  function init(){
    if(!active()) return;
    wrap('submitLogin');
    wrapFp();
    setInterval(check, CHECK_MS);
    window.addEventListener('online', check);
    window.addEventListener('offline', function(){ offlineNow = true; if(signedInStaff()) showBar(true); check(); });
    setTimeout(check, 4000);
  }
  window.MASMS_ONLINE_LOGIN = { ping: ping, gate: gate, check: check, OFFLINE_LIMIT_MIN: OFFLINE_LIMIT_MIN };
  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function(){ setTimeout(init, 0); });
  else setTimeout(init, 0);
})();
