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
  function pingOnce(){
    if(unlinked()) return Promise.resolve('offline');
    // navigator.onLine is NOT trusted: Firefox and Edge report false on VPNs, some Wi-Fi/proxy set-ups and Windows "limited
    // connectivity" even when the server is reachable, which used to block every sign-in. The real request below decides.
    var token = lsGet(TOKEN_KEY), ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = setTimeout(function(){ if(ctl) ctl.abort(); }, PING_TIMEOUT);
    var opts = { cache: 'no-store', headers: token ? { Authorization: 'Bearer ' + token } : {} };
    if(ctl) opts.signal = ctl.signal;
    return fetch(API + (token ? '/auth/me' : '/auth/status'), opts).then(function(r){
      if(r.status === 401 || r.status === 403){ clearTimeout(timer); return 'rejected'; }
      if(!r.ok){ clearTimeout(timer); return (r.status===502||r.status===503||r.status===504)?'slow':'offline'; }
      return r.json().then(function(j){
        clearTimeout(timer);
        var real = j && typeof j === 'object' && (token ? typeof j.username === 'string' : typeof j.needsSetup === 'boolean');
        if(real && token && typeof j.token === 'string'){   // the server renewed this device's cloud sign-in: keep it
          lsSet(TOKEN_KEY, j.token);
          try{ if(window.MASMS_CLOUD && MASMS_CLOUD.setToken) MASMS_CLOUD.setToken(j.token); }catch(e){}
        }
        return real ? 'ok' : 'offline';
      }, function(){ clearTimeout(timer); return 'offline'; });
    }).catch(function(){ clearTimeout(timer); return 'slow'; });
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
    return fetch(API + '/portal/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: user, password: pass }) })
      .then(function(r){
        lastLearnerStatus = r.status;
        if(r.status !== 200 && r.status !== 409) return false;
        return r.json().then(function(j){ return !!j && typeof j === 'object' && (r.status === 200 ? typeof j.token === 'string' : typeof j.error === 'string'); }, function(){ return false; });
      }, function(){ lastLearnerStatus = 0; return false; });
  }

  // Ask the server whether the typed details are a staff account in some school. 200 gives this device that school's token.
  function staffConnect(){
    var u = document.getElementById('login_username'), p = document.getElementById('login_password');
    var user = u && u.value.trim(), pass = p && p.value.trim();
    if(!user || !pass) return Promise.resolve({ status: 400 });
    return fetch(API + '/staff/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: user, password: pass }) })
      .then(function(r){
        return r.json().then(function(j){
          j = (j && typeof j === 'object') ? j : {};
          return { status: r.status, token: (r.status === 200 && typeof j.token === 'string') ? j.token : null, error: typeof j.error === 'string' ? j.error : '', tenant: (j.user && typeof j.user.tenant === 'string') ? j.user.tenant : '' };
        }, function(){ return { status: r.status }; });
      });
  }

  // System Developer: the server checks the typed details and connects this device to the platform account by itself (POST /api/sysdev/connect).
  function sysdevConnect(user, pass){
    return fetch(API + '/sysdev/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: user, password: pass }) })
      .then(function(r){
        return r.json().then(function(j){
          j = (j && typeof j === 'object') ? j : {};
          return { status: r.status, token: (r.status === 200 && typeof j.token === 'string') ? j.token : null, error: typeof j.error === 'string' ? j.error : '' };
        }, function(){ return { status: r.status }; });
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
      if(signedIn && c.tenant && r.tenant && c.tenant() === r.tenant){ if(c.setToken) c.setToken(r.token); checking = false; stamp(); go(); return; }
      if(c.connect){
        var tu = document.getElementById('login_username').value, tp = document.getElementById('login_password').value;
        return c.connect(r.token).then(function(){
          var u1 = document.getElementById('login_username'), p1 = document.getElementById('login_password');
          if(u1) u1.value = tu; if(p1) p1.value = tp;
          checking = false; stamp(); go();
        });
      }
    }
    if(r.status === 400) return fail('Enter your username and password. (A fingerprint works once this device has signed in with a password.)');
    if((r.status === 409 || r.status === 403) && r.error) return fail(r.error);
    // A sales agent (kept in the System Developer's roster, not in a school): the server checks the details and sends the agent's own data.
    var agentP = (window.MASMS_AGENT && MASMS_AGENT.login && r.status !== 429) ? (function(){ var u2 = document.getElementById('login_username'), p2 = document.getElementById('login_password'); return MASMS_AGENT.login(u2 ? u2.value.trim() : '', p2 ? p2.value.trim() : ''); })() : Promise.resolve({ ok: false });
    return agentP.then(function(ag){
      if(ag && ag.ok){ checking = false; stamp(); go(); return; }
      if(ag && ag.status === 409 && ag.error) return fail(ag.error);
      return learnerAccepted().then(function(ok){
        if(ok){ checking = false; go(); return; }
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

  // Run `go` only when the server can be reached and the cloud sign-in is valid; otherwise explain and stay on the login page.
  var checking = false;
  function gate(go){
    if(!active()) return go();
    if(checking) return;
    checking = true;
    ping().then(function(st){
      if(st === 'offline'){ checking = false; say(unlinked() ? 'This app is not linked to the MASMS server yet. Open the MASMS website on this phone and tap "Open it and connect to this school server", or install the latest app.' : 'No internet connection. Connect to the internet to sign in.'); return; }
      var c = window.MASMS_CLOUD;
      if(st === 'rejected' || !c.signedIn()){
        // This device is not connected to a school yet. Nobody is asked to sign in to the cloud: the server finds the school that
        // holds the typed staff details and connects the device to it by itself, then the normal sign-in carries on. (The System
        // Developer, whose details are not in any school, makes the one-time platform connection instead.)
        var fail = function(msg){ checking = false; say(msg); };
        if(typedSysDev() && c.connect){
          var u0 = document.getElementById('login_username'), p0 = document.getElementById('login_password'), tu0 = u0.value, tp0 = p0.value;
          // The System Developer's device links itself: the server checks the typed details (no cloud username/password is asked for).
          return sysdevConnect(tu0.trim(), tp0.trim()).then(function(r){
            if(r.token){
              return c.connect(r.token).then(function(){
                var u1 = document.getElementById('login_username'), p1 = document.getElementById('login_password');
                if(u1) u1.value = tu0; if(p1) p1.value = tp0;
                checking = false; stamp(); go();
              });
            }
            if(r.status === 429) return fail('Too many sign-in attempts from this network. Wait about 15 minutes and try again.');
            if(r.status === 501) return fail(r.error || 'This server is not set up to connect the System Developer automatically.');
            return fail(r.error || 'Could not connect this device to the MASMS server. Check the connection and try again.');
          }, function(){ fail('No internet connection. Connect to the internet to sign in.'); });
        }
        staffConnect().then(function(r){ return staffAnswer(r, fail, go, false); }, function(){ fail('No internet connection. Connect to the internet to sign in.'); });
        return;
      }
      // Server-first. This device already holds a school's cloud sign-in. First send this device's latest changes and load the server's
      // newest data (max ~8s), then have the SERVER confirm the typed details, exactly as on a device that has never signed in. A person
      // known only to this device's own copy of the data is no longer let in. The platform owner's device and the System Developer's own
      // sign-in are not school accounts, so they carry on as before.
      var done = false, proceed = function(){ if(done) return; done = true; checking = false; stamp(); go(); };
      var skipVerify = false; try{
        var tu0 = document.getElementById('login_username'), tp0 = document.getElementById('login_password');
        var typedNothing = !(tu0 && tu0.value.trim() && tp0 && tp0.value.trim());   // fingerprint sign-in: no password was typed, so there is nothing for the server to check
        skipVerify = typedSysDev() || typedNothing || !!(c.isPlatform && c.isPlatform());
      }catch(e){}
      var fail2 = function(msg){ checking = false; say(msg); };
      var synced = Promise.resolve().then(function(){ return c.syncNow(); }).then(function(){}, function(){});
      var limit = new Promise(function(res){ setTimeout(res, 8000); });
      if(skipVerify){ Promise.race([synced, limit]).then(proceed); return; }
      Promise.race([synced, limit]).then(function(){ return staffConnect(); }).then(function(r){ return staffAnswer(r, fail2, proceed, true); },
        function(){ fail2('No internet connection. Connect to the internet to sign in.'); });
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
