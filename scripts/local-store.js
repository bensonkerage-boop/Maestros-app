/* MASMS on-device storage: keeps a full snapshot of the app's data on the phone/browser itself
   (IndexedDB, falling back to localStorage), restores it on start, and keeps one older copy.
   Works with no internet or server. Cloud sync (cloud-sync.js) still runs on top when signed in.
   Uses the app's own globals (collectBackupData, applyPlatformData, loadSchoolData, render). */
(function(){
  // Change tracker shared with cloud-sync.js. The autosave timers used to serialize and hash the whole dataset
  // every few seconds even when nothing had changed; now they skip that while this epoch has not moved.
  // The epoch moves on every render() and on any user input/click/key, which covers every way data is edited.
  // A full check still happens at least every RECHECK ms, and always when the app is hidden or closed.
  var D=window.MASMS_DIRTY;
  if(!D){
    D=window.MASMS_DIRTY={ epoch:1, RECHECK:60*1000, bump:function(){ D.epoch++; } };
    ['input','change','click','keydown','paste','drop'].forEach(function(t){ document.addEventListener(t,D.bump,true); });
  }
  (function wrapRender(){
    var r=window.render;
    if(typeof r==='function'&&!r.__dirtyWrapped){
      var w=function(){ D.epoch++; return r.apply(this,arguments); };
      w.__dirtyWrapped=true; window.render=w;
    }
  })();

  var DB='masmsLocal', STORE='kv', KEY='snapshot', PREV='snapshotPrev', SYNCED='masmsLocalSyncedHash';
  var PREV_EVERY=30*60*1000, TICK=5000;
  var ready=false, readFailed=false, busy=false, state='load', errMsg='';
  var lastHash='', lastObj=null, prevAt=0, hadUnsynced=false, resolveReady;
  var seenEpoch=-1, seenAt=0;   // change-tracker state at the last full serialization
  var readyP=new Promise(function(r){ resolveReady=r; });
  // Server-first (online-only builds with a cloud sign-in): the server's copy is what the app loads and works from. This device's copy is a
  // CACHE: it is read at start-up but NOT put on screen, and autosave is held so it cannot be overwritten by an empty/demo screen. It is
  // used only if the server cannot be reached (applyCache) and is handed back to cloud-sync to merge when this device has changes the
  // server never received. dataReady resolves once it is known where the data comes from (server, cache, or no sign-in yet).
  var held=false, cached=null, cacheApplied=false, resolveData, settled=false, holdTimer=null;
  var dataP=new Promise(function(r){ resolveData=r; });
  function settle(){ if(!settled){ settled=true; resolveData(); } }
  function hasToken(){ try{ return !!localStorage.getItem('masmsCloudToken'); }catch(e){ return false; } }
  // Server-only no longer depends on a sign-in token: on the hosted site and the Android app the device must never keep school data, so signing
  // out, an expired token (401) or a first start before sign-in cannot switch autosave back on and write the school's data to the phone.
  function deferApply(){ return !!window.MASMS_ONLINE_ONLY; }
  // SERVER-ONLY: on the hosted site and the Android app, once signed in to the school's server, this device keeps NO copy of the school's data.
  // Nothing is written here (no autosave, no write-after-confirm, none when the app is hidden or closed), the server is the single source of
  // truth and always wins, and when it cannot be reached the app stops and waits instead of working from a copy (see cloud-sync.js).
  // Only the standalone offline build, which has no server, still keeps its data on the device.
  var serverOnly=deferApply;
  function release(){ held=false; if(holdTimer){ clearTimeout(holdTimer); holdTimer=null; } settle(); }
  function applyCache(){
    if(cacheApplied) return true;
    var ok=false;
    if(cached&&cached.json){ ok=apply(parse(cached)); if(ok){ cacheApplied=true; lastObj=cached; lastHash=cached.hash||''; } }
    release(); return ok;
  }

  // same hash + replacer as cloud-sync.js so both sides can compare snapshots
  function hash(s){ var h=5381,i=s.length; while(i) h=(h*33)^s.charCodeAt(--i); return String(h>>>0)+':'+s.length; }
  function skipExported(k,v){ return k==='exportedAt'?undefined:v; }

  // Every storage call is time-limited: a database that never answers (some desktop webviews do this)
  // must not leave autosave stuck in "busy" forever.
  function withTimeout(p,ms,what){
    return new Promise(function(res,rej){
      var t=setTimeout(function(){ rej(new Error(what+' timed out')); },ms);
      p.then(function(v){ clearTimeout(t); res(v); },function(e){ clearTimeout(t); rej(e); });
    });
  }
  var dbP=null, idbDeadUntil=0;   // after a failed open, skip IndexedDB for a minute and use the fallback straight away
  function idb(){
    if(dbP) return dbP;
    if(Date.now()<idbDeadUntil) return Promise.reject(new Error('IndexedDB unavailable'));
    dbP=withTimeout(new Promise(function(res,rej){
      if(!window.indexedDB) return rej(new Error('IndexedDB unavailable'));
      var q; try{ q=indexedDB.open(DB,1); }catch(e){ return rej(e); }
      q.onupgradeneeded=function(){ q.result.createObjectStore(STORE); };
      q.onsuccess=function(){ var db=q.result; db.onclose=function(){ dbP=null; }; db.onversionchange=function(){ try{ db.close(); }catch(e){} dbP=null; }; res(db); };
      q.onerror=function(){ rej(q.error); };
      q.onblocked=function(){ rej(new Error('IndexedDB blocked')); };
    }),6000,'IndexedDB open').catch(function(e){ dbP=null; idbDeadUntil=Date.now()+60000; throw e; });
    return dbP;
  }
  function lsKey(k){ return 'masmsLocal:'+k; }

  // localStorage fallback (used when IndexedDB is unavailable, e.g. some desktop webviews on file://).
  // It holds only ~5MB, so large data is gzip-compressed first when the browser supports it.
  function b64FromBytes(u8){ var s='',i,CH=0x8000; for(i=0;i<u8.length;i+=CH) s+=String.fromCharCode.apply(null,u8.subarray(i,i+CH)); return btoa(s); }
  function bytesFromB64(b){ var s=atob(b),u=new Uint8Array(s.length),i; for(i=0;i<s.length;i++) u[i]=s.charCodeAt(i); return u; }
  function streamBytes(stream,input){
    var w=stream.writable.getWriter(); w.write(input); w.close();
    return new Response(stream.readable).arrayBuffer().then(function(b){ return new Uint8Array(b); });
  }
  function lsSet(k,obj){
    var json=JSON.stringify(obj);
    try{ localStorage.setItem(lsKey(k),json); return Promise.resolve(); }catch(e){
      if(typeof CompressionStream==='undefined') return Promise.reject(e);
      return streamBytes(new CompressionStream('gzip'),new TextEncoder().encode(json)).then(function(u8){
        localStorage.setItem(lsKey(k),'gz:'+b64FromBytes(u8));
      });
    }
  }
  function lsGet(k){
    var s=localStorage.getItem(lsKey(k)); if(!s) return Promise.resolve(null);
    if(s.slice(0,3)!=='gz:') return Promise.resolve(JSON.parse(s));
    return streamBytes(new DecompressionStream('gzip'),bytesFromB64(s.slice(3))).then(function(u8){ return JSON.parse(new TextDecoder().decode(u8)); });
  }
  function get(k){
    return idb().then(function(db){ return withTimeout(new Promise(function(res,rej){
      var r=db.transaction(STORE,'readonly').objectStore(STORE).get(k);
      r.onsuccess=function(){ res(r.result||null); }; r.onerror=function(){ rej(r.error); };
    }),10000,'IndexedDB read'); }).catch(function(){
      return lsGet(k);   // throws -> caller treats as a read failure
    });
  }
  function put(k,obj){
    return idb().then(function(db){ return withTimeout(new Promise(function(res,rej){
      var t=db.transaction(STORE,'readwrite'); t.objectStore(STORE).put(obj,k);
      t.oncomplete=function(){ res(); }; t.onerror=function(){ rej(t.error); }; t.onabort=function(){ rej(t.error||new Error('write aborted')); };
    }),15000,'IndexedDB write'); }).catch(function(){ return lsSet(k,obj); });
  }

  function syncedHash(){ try{ return localStorage.getItem(SYNCED)||''; }catch(e){ return ''; } }

  function parse(o){ try{ return o&&o.json?JSON.parse(o.json):null; }catch(e){ return null; } }
  function apply(data){
    if(!data||typeof data!=='object'||!data.schoolData||typeof data.schoolData!=='object') return false;
    if(Array.isArray(data.schools)&&data.schools.length) schools=data.schools;
    if(data.schoolProfiles&&typeof data.schoolProfiles==='object') schoolProfiles=data.schoolProfiles;
    schoolData=data.schoolData;
    try{ applyPlatformData(data); }catch(e){ console.warn('platform data',e); }
    currentSchool=(typeof data.currentSchool==='string'&&schools.indexOf(data.currentSchool)>-1)?data.currentSchool:schools[0];
    loadSchoolData(currentSchool);
    try{ render(); }catch(e){ console.warn('render after local restore',e); }
    return true;
  }

  function snapshot(){
    var snap=collectBackupData();
    var json=JSON.stringify(snap,skipExported);
    return { snap:snap, json:json, h:hash(json) };
  }

  // Write-through: while the device is connected to the server (online-only build, signed in, last upload fine) every change goes to the SERVER
  // first. This device's copy is then written only AFTER the server confirmed it (commit, called by cloud-sync), so the phone never holds
  // something the server does not. When the server cannot be reached (offline, error) this device's autosave takes over, as the fallback.
  function serverMode(){ try{ return !!(window.MASMS_ONLINE_ONLY&&window.MASMS_CLOUD&&window.MASMS_CLOUD.serverMode&&window.MASMS_CLOUD.serverMode()); }catch(e){ return false; } }
  function commit(json,h){
    if(serverOnly()) return Promise.resolve();   // server-only: the device never keeps a copy
    if(stopped||!ready||readFailed||held||window.MASMS_NO_PERSIST||!json) return Promise.resolve();
    if(busy) return new Promise(function(r){ setTimeout(r,300); }).then(function(){ return commit(json,h); });
    busy=true;
    var now=Date.now(), obj={ savedAt:new Date(now).toISOString(), hash:h, json:json };
    var rotate=(lastObj&&now-prevAt>PREV_EVERY)?put(PREV,lastObj).then(function(){ prevAt=now; }).catch(function(){}):Promise.resolve();
    return rotate.then(function(){ return put(KEY,obj); }).then(function(){ lastHash=h; lastObj=obj; state='ok'; errMsg=''; })
      .catch(function(e){ state='err'; errMsg=(e&&e.message)||'could not write to phone storage'; })
      .then(function(){ busy=false; paint(); });
  }

  // idle=true is the timer path: skip the expensive serialize+hash while nothing has changed.
  var stopped=false;   // set by wipe(): the page is about to reload, nothing may be written back
  function save(force,idle,safety){
    if(serverOnly()) return Promise.resolve();   // server-only: nothing is written to this device, not even when the app is closing
    if(stopped||!ready||readFailed||busy||held||window.MASMS_NO_PERSIST) return Promise.resolve();
    if(!safety&&serverMode()) return Promise.resolve();   // the server is written first; commit() stores the confirmed copy here afterwards
    if(idle&&!force&&D.epoch===seenEpoch&&Date.now()-seenAt<D.RECHECK) return Promise.resolve();
    var ep=D.epoch, s; try{ s=snapshot(); }catch(e){ return Promise.resolve(); }
    seenEpoch=ep; seenAt=Date.now();
    if(!force&&s.h===lastHash) return Promise.resolve();
    if(safety&&serverMode()&&s.h===syncedHash()) return Promise.resolve();   // closing the app: only keep what the server has not confirmed
    busy=true; state='saving';
    var now=Date.now(), obj={ savedAt:new Date(now).toISOString(), hash:s.h, json:s.json };   // serialized: the live app objects keep changing
    var rotate=(lastObj&&now-prevAt>PREV_EVERY)?put(PREV,lastObj).then(function(){ prevAt=now; }).catch(function(){}):Promise.resolve();
    return rotate.then(function(){ return put(KEY,obj); }).then(function(){
      lastHash=s.h; lastObj=obj; state='ok'; errMsg='';
    }).catch(function(e){
      state='err'; errMsg=(e&&e.message)||'could not write to phone storage';
      seenEpoch=-1;   // a failed write must be retried on the next tick even if nothing else changes
    }).then(function(){ busy=false; paint(); });
  }

  // Delete everything this device holds of the school's data (the saved copy, the older copy, the merge base and the synced marker).
  var purged=false;
  function del(k){
    return idb().then(function(db){ return withTimeout(new Promise(function(res,rej){
      var t=db.transaction(STORE,'readwrite'); t.objectStore(STORE).delete(k);
      t.oncomplete=function(){ res(); }; t.onerror=function(){ rej(t.error); }; t.onabort=function(){ rej(t.error||new Error('delete aborted')); };
    }),10000,'IndexedDB delete'); }).catch(function(){}).then(function(){ try{ localStorage.removeItem(lsKey(k)); }catch(e){} });
  }
  function purge(){
    if(purged||!serverOnly()) return Promise.resolve();
    purged=true; lastObj=null; cached=null; hadUnsynced=false;
    try{ localStorage.removeItem(SYNCED); }catch(e){}
    return Promise.all([del(KEY),del(PREV),del('syncBase')]).then(function(){ paint(); });
  }

  function savedLabel(){
    if(serverOnly()) return 'Stored on the school server only · nothing is saved on this device';
    if(state==='err') return '⚠ Phone storage problem: '+errMsg+' — download a backup now';
    if(state==='load') return 'Checking phone storage…';
    if(readFailed) return '⚠ Could not read phone storage — autosave paused. Download a backup.';
    if(!lastObj) return 'Not saved on this device yet';
    var d=new Date(lastObj.savedAt);
    return 'Saved on this device · '+d.toLocaleDateString()+' '+d.toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});
  }
  function paint(){ var el=document.getElementById('masmsLocalStatus'); if(el) el.textContent=savedLabel(); }

  function restorePrevious(){
    try{ if(typeof currentUserRole!=='undefined'&&currentUserRole!=='System Developer') return Promise.resolve(false); }catch(e){}   // only the System Developer restores
    return get(PREV).then(function(o){
      if(!o||!o.json){ alert('There is no earlier copy on this device yet.'); return false; }
      var when=new Date(o.savedAt).toLocaleString();
      if(!confirm('Replace the current data with the earlier copy from '+when+'?\n\nAnything entered since then will be lost. Download a backup first if unsure.')) return false;
      if(!apply(parse(o))){ alert('The earlier copy could not be read.'); return false; }
      return save(true).then(function(){ return true; });
    }).catch(function(e){ alert('Could not read the earlier copy: '+((e&&e.message)||e)); return false; });
  }

  var firstLoad=true;
  function init(){
    if(firstLoad){ try{ if(navigator.storage&&navigator.storage.persist) navigator.storage.persist(); }catch(e){} }
    return get(KEY).then(function(o){
      readFailed=false; errMsg='';
      if(firstLoad){
        if(deferApply()){
          // server-first: keep the saved copy aside as a cache; cloud-sync decides what goes on screen
          // Server-only: an older copy is looked at ONCE, only to rescue changes the server never received (made before this device stopped
          // keeping copies). A copy the server already has is not kept; every stored copy is deleted once the server has answered (purge).
          held=true; cached=(o&&o.json&&o.hash&&o.hash!==syncedHash())?o:null;
          if(cached){ lastObj=o; lastHash=o.hash||''; hadUnsynced=true; }
          holdTimer=setTimeout(function(){ if(held) release(); },20000);   // safety only: never work from a copy, the server decides what is on screen
        } else if(o&&o.json&&apply(parse(o))){
          lastObj=o; lastHash=o.hash||''; cacheApplied=true;
          hadUnsynced=!!o.hash&&o.hash!==syncedHash();
        }
      } else if(o&&o.json){
        // The first read failed, so this copy was never loaded. Saving now would overwrite it with
        // whatever is on screen, so autosave stays paused until the app is restarted and loads it.
        readFailed=true; errMsg='an earlier copy exists on this device; restart the app to load it';
      }
    }).catch(function(e){ readFailed=true; errMsg=(e&&e.message)||''; })
      .then(function(){ firstLoad=false; ready=true; state=readFailed?'err':'ok'; paint(); resolveReady(); if(!held) settle(); });
  }
  // A read problem used to pause autosave until the app was restarted. Now it is retried every half minute,
  // and saving resumes as soon as the stored copy can be read (or is confirmed empty).
  var retryAt=0;
  function retryRead(){
    if(!readFailed||busy||Date.now()<retryAt) return;
    retryAt=Date.now()+30000; dbP=null; init();
  }

  // Remove everything this device keeps (used when a different school signs in on a shared device, so one school's
  // data can never be uploaded into another school's account). The caller reloads the page afterwards.
  function wipe(){
    stopped=true;
    try{ Object.keys(localStorage).forEach(function(k){ if(k.indexOf('masmsLocal')===0||k==='masmsSessionL') localStorage.removeItem(k); }); }catch(e){}
    try{ sessionStorage.removeItem('masmsSession'); sessionStorage.removeItem('masms_landing_seen'); }catch(e){}
    return new Promise(function(res){
      try{
        var q=indexedDB.deleteDatabase(DB);
        q.onsuccess=q.onerror=q.onblocked=function(){ res(); };
        setTimeout(res,1500);
      }catch(e){ res(); }
    });
  }

  window.MASMS_LOCAL={
    ready:readyP,
    dataReady:dataP,
    applyCache:applyCache,
    release:release,
    settle:settle,
    syncedHash:syncedHash,
    held:function(){ return held; },
    commit:commit,
    purge:purge,
    serverOnly:serverOnly,
    wipe:wipe,
    saveNow:function(){ return save(true); },
    tick:function(){ retryRead(); save(false,true); paint(); },   // what the autosave timer runs
    status:savedLabel,
    restorePrevious:restorePrevious,
    // cloud-sync tells us which snapshot hash the server holds, so we can tell if this device has un-uploaded changes
    markSynced:function(h){ if(serverOnly()) return; try{ localStorage.setItem(SYNCED,h||''); }catch(e){} },
    // true once, right after start-up, if the restored data had changes the cloud never received
    takeUnsynced:function(){ var v=hadUnsynced; hadUnsynced=false; return v; },
    // the data as last synced with the cloud: the starting point for combining marks entered here and on another device
    saveBase:function(json,version){ if(serverOnly()) return Promise.resolve(); return put('syncBase',{ json:json, version:version||0 }).catch(function(){}); },
    loadBase:function(){ return get('syncBase'); }
  };

  document.addEventListener('DOMContentLoaded',init);
  setInterval(function(){ window.MASMS_LOCAL.tick(); },TICK);
  // the app is hidden or closing: anything the server has not confirmed yet is kept on this device so it cannot be lost
  document.addEventListener('visibilitychange',function(){ if(document.hidden) save(false,false,true); });
  window.addEventListener('pagehide',function(){ save(false,false,true); });
})();
