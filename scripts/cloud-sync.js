/* MASMS cloud sync: signs in to the API, loads saved data on start, autosaves changes, and pulls in changes saved by
   other signed-in devices (checked every 15s, when the app is reopened/refocused, and when the connection returns).
   Uses the app's own globals (collectBackupData, applyPlatformData, loadSchoolData, render). */
(function(){
  var TOKEN_KEY='masmsCloudToken', TENANT_KEY='masmsCloudTenant', API=(window.MASMS_API_BASE||'')+'/api';
  var me=null, token=null, version=0, lastHash='', ready=false, busy=false, pulling=false, state='off';
  var upPct=-1, PROG_MIN=50000;   // upload progress (0-100) of a big save in flight, -1 = none: shown as a ring and a percentage on the cloud button
  var seenEpoch=-1, seenAt=0;   // MASMS_DIRTY (local-store.js) state at the last full serialization
  var baseStr=null, lastSnapStr=null;   // baseStr = text of the data as last synced with the cloud (the common starting point for merging marks)
  // The copy the server last confirmed, for patch uploads (scripts/patch.js, POST /api/data/patch): baseVer = the server version it is a copy of
  // (-1 = not known to match: no patch is built on it), baseObj / baseHashV = its parsed form and hash, kept so each save only parses the new copy.
  var baseVer=-1, baseObj=null, baseHashV=null, patchMiss=0, patchOffUntil=0, PATCH_MIN=20000;
  try{ token=localStorage.getItem(TOKEN_KEY); }catch(e){}

  function hash(s){ var h=5381,i=s.length; while(i) h=(h*33)^s.charCodeAt(--i); return String(h>>>0)+':'+s.length; }
  // Large uploads (the school's whole data) are sent gzip-compressed when the browser can: several times fewer bytes on a mobile
  // connection. The server inflates the body before its normal size check. Any failure falls back to the plain JSON upload.
  function gzipText(str){
    if(typeof CompressionStream!=='function'||typeof Response!=='function'||typeof Blob!=='function') return Promise.resolve(null);
    try{ return new Response(new Blob([str]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer().then(function(b){ return b; },function(){ return null; }); }catch(e){ return Promise.resolve(null); }
  }
  // onProg(percent): only for big uploads. fetch() cannot report upload progress, so those go through XMLHttpRequest (same headers, same errors).
  function xhrSend(method,path,headers,payload,onProg){
    return new Promise(function(res,rej){
      var x=new XMLHttpRequest(); x.open(method,API+path);
      Object.keys(headers).forEach(function(k){ x.setRequestHeader(k,headers[k]); });
      x.upload.onprogress=function(e){ if(e.lengthComputable&&e.total) onProg(Math.min(99,Math.floor(e.loaded*100/e.total))); };
      x.onload=function(){ var j={}; try{ j=JSON.parse(x.responseText); }catch(e){}
        if(x.status<200||x.status>=300){ var er=new Error(j.error||('HTTP '+x.status)); er.status=x.status; rej(er); return; }
        onProg(100); res(j); };
      x.onerror=x.ontimeout=x.onabort=function(){ rej(new Error('Network error')); };
      x.send(payload);
    });
  }
  function api(method,path,body,onProg){
    var headers=Object.assign({'Content-Type':'application/json'},token?{Authorization:'Bearer '+token}:{});
    var text=body?JSON.stringify(body):undefined;
    var prep=(text&&text.length>20000)?gzipText(text).then(function(z){ if(z&&z.byteLength<text.length*0.9){ headers['Content-Encoding']='gzip'; return z; } return text; }):Promise.resolve(text);
    if(onProg&&typeof XMLHttpRequest==='function'&&!window.MASMS_NO_XHR) return prep.then(function(payload){ return xhrSend(method,path,headers,payload,onProg); });
    return prep.then(function(payload){ return fetch(API+path,{method:method,headers:headers,body:payload}); })
      .then(function(r){ return r.json().catch(function(){return {};}).then(function(j){ if(!r.ok){ var e=new Error(j.error||('HTTP '+r.status)); e.status=r.status; throw e; } return j; }); });
  }
  // Exams released (published) on this device: "term||exam||class". A new one appearing in data from another device is announced at once,
  // and a release made here is uploaded at once (no waiting for the next timer tick), so admins' and teachers' dashboards update in seconds.
  function pubSet(){
    var o={};
    try{ examTerms.forEach(function(t){ (t.groups||[]).forEach(function(g){ (g.rows||[]).forEach(function(r){ if(r&&r.published) o[t.term+'||'+g.exam+'||'+r.class]=(r.released?'R':'P'); }); }); }); }catch(e){}
    return o;
  }
  var lastPub=null;
  function newlyPublished(before,after){ return Object.keys(after).filter(function(k){ return !before[k]; }); }
  // an exam only counts as announced once it is RELEASED (published-but-held exams must not be announced)
  function newlyReleased(before,after){ return Object.keys(after).filter(function(k){ return after[k]==='R' && before[k]!=='R'; }); }
  // publish, release, unlock or unpublish on this device: any change of an exam's state is uploaded at once
  function pubChanged(a,b){ var ka=Object.keys(a), kb=Object.keys(b); if(ka.length!==kb.length) return true; return kb.some(function(k){ return a[k]!==b[k]; }); }
  function apply(data,announce){
    var before=announce?pubSet():null;
    if(Array.isArray(data.schools)) schools=data.schools;
    if(data.schoolProfiles && typeof data.schoolProfiles==='object') schoolProfiles=data.schoolProfiles;
    schoolData=data.schoolData;
    // data saved before photos were stored separately still holds them: upload once more to move them out
    sawInline=!photosOff&&JSON.stringify(data,function(k,v){ return k==='photo'&&isPhoto(v)?'@inline':(k==='studentPhotos'&&v&&Object.keys(v).some(function(i){ return isPhoto(v[i]); })?'@inline':v); }).indexOf('@inline')>-1;
    try{ applyPlatformData(data); }catch(e){ console.warn('platform data',e); }
    currentSchool=(typeof data.currentSchool==='string' && schools.indexOf(data.currentSchool)>-1)?data.currentSchool:schools[0];
    loadSchoolData(currentSchool);
    var after=pubSet(), fresh=before?newlyReleased(before,after):[];
    lastPub=after;
    try{ render(); }catch(e){ console.warn('render after cloud load',e); }
    hydrate();
    if(sawInline) setTimeout(function(){ lastHash=''; baseVer=-1; seenEpoch=-1; save(); },1500);
    if(fresh.length){
      var f=fresh[0].split('||'), more=fresh.length>1?(' (+'+(fresh.length-1)+' more)'):'';
      toast('Exam results released: '+f[1]+' – '+f[2]+more);
    }
  }

  var pill=document.createElement('button');
  pill.type='button';
  pill.style.cssText='display:none;position:fixed;left:10px;bottom:10px;z-index:2147483000;border:0;border-radius:999px;padding:6px 12px;font:600 12px Inter,sans-serif;cursor:pointer;color:#fff;box-shadow:0 2px 8px rgba(0,0,0,.25)';
  function paint(){
    var m={off:['#6b7a99','Cloud: sign in'],ok:['#1a9b5a','Cloud: saved'],sync:['#e0900b','Cloud: syncing…'],err:['#d63a3a','Cloud: error — retry']}[state];
    pill.style.background=m[0];
    if(state==='sync'&&upPct>=0){
      // circular progress: a ring filled to the percentage (its hole is the button's own colour), then the number
      pill.innerHTML='<span style="display:inline-block;width:15px;height:15px;border-radius:50%;margin-right:7px;vertical-align:-3px;background:radial-gradient(closest-side,'+m[0]+' 58%,transparent 62%),conic-gradient(#fff '+upPct+'%,rgba(255,255,255,.3) 0)"></span>Saving '+upPct+'%';
      pill.setAttribute('aria-label','Saving '+upPct+' percent');
    } else { pill.removeAttribute('aria-label'); pill.textContent='☁ '+m[1].replace('Cloud: ',''); }
  }
  function setPct(p){ upPct=p; paint(); }
  function setState(s){ state=s; if(s!=='sync') upPct=-1; paint(); try{ window.dispatchEvent(new Event('masms-cloud')); }catch(e){} }
  function signOut(){ token=null; ready=false; me=null; try{localStorage.removeItem(TOKEN_KEY);}catch(e){} setState('off'); try{ setNetDown(false); }catch(e){} }
  // Only the System Developer connects the device to the cloud (once, from the login page or the top bar) and manages it afterwards;
  // nobody else is offered the cloud sign-in, sign-out or account screens. A connected device stays connected (the token renews itself).
  var setupOpen=false, afterSetup=null;
  function isSysDev(){ try{ return !!isLoggedIn && currentUserRole==='System Developer'; }catch(e){ return false; } }
  pill.onclick=function(){
    if(!isSysDev() && !setupOpen){ toast('Only the System Developer can connect or change the cloud sign-in.'); return; }
    if(!token) openDialog(); else openAccount();
  };

  // used by the top-bar / mobile menu "cloud" link
  window.MASMS_CLOUD={ click:function(){ pill.onclick(); }, label:function(){ return {off:'Sign in to cloud',ok:'Cloud: saved',sync:'Cloud: syncing…',err:'Cloud: error – retry'}[state]; }, signedIn:function(){ return !!token; }, setup:function(cb){ if(token){ if(cb) cb(); return; } setupOpen=true; afterSetup=cb||null; openDialog(); }, isSysDev:isSysDev, connect:function(t){ token=t; try{ localStorage.setItem(TOKEN_KEY,t); }catch(e){} return Promise.resolve(start()); }, linkSchools:function(){ return linkSchools(); }, removeSchool:removeSchool, pullAgentChanges:pullAgentChanges, setToken:function(t){ if(t&&t!==token){ token=t; try{ localStorage.setItem(TOKEN_KEY,t); }catch(e){} } }, syncNow:function(){ return (ready?Promise.resolve():Promise.resolve(start())).then(function(){ return pull(true); }).then(function(){ save(); }); }, tenant:function(){ return me&&me.tenant||''; }, isPlatform:function(){ return !!(me&&me.platform); }, state:function(){ return state; }, serverMode:function(){ return !!token&&ready&&state!=='err'; }, accountsSaved:function(){ try{ return !!lastDirHash&&lastDirHash===hash(JSON.stringify(signInDirectory(collectBackupData()))); }catch(e){ return false; } }, unsaved:function(){ return unsavedNow(); }, api:function(m,path,body){ return api(m,path,body); } };

  function openDialog(){
    api('GET','/auth/status').catch(function(){return {};}).then(function(st){
      var d=document.createElement('div');
      d.style.cssText='position:fixed;inset:0;background:rgba(10,20,40,.55);z-index:2147483001;display:flex;align-items:center;justify-content:center;font-family:Inter,sans-serif';
      d.innerHTML='<form style="background:#fff;border-radius:14px;padding:22px;width:320px;max-width:92vw;display:grid;gap:10px"><b style="font-size:16px">'+(st.needsSetup?'Create the platform owner account':'Connect this device (System Developer)')+'</b><input name="u" placeholder="Username" autocomplete="username" style="padding:10px;border:1px solid #cfd8ea;border-radius:8px"><input name="p" type="password" placeholder="Password (8+ chars)" autocomplete="current-password" style="padding:10px;border:1px solid #cfd8ea;border-radius:8px"><div class="e" style="color:#d63a3a;font-size:12px;min-height:14px"></div><div style="display:flex;gap:8px;justify-content:flex-end"><button type="button" class="c" style="padding:8px 14px;border:1px solid #cfd8ea;background:#fff;border-radius:8px;cursor:pointer">Cancel</button><button style="padding:8px 16px;border:0;background:#1a1aff;color:#fff;border-radius:8px;font-weight:600;cursor:pointer">'+(st.needsSetup?'Create':'Sign in')+'</button></div></form>';
      document.body.appendChild(d);
      var f=d.firstChild; d.querySelector('.c').onclick=function(){ d.remove(); setupOpen=false; afterSetup=null; };
      f.onsubmit=function(ev){ ev.preventDefault();
        api('POST',st.needsSetup?'/auth/register':'/auth/login',{username:f.u.value,password:f.p.value}).then(function(r){
          token=r.token; try{localStorage.setItem(TOKEN_KEY,token);}catch(e){} d.remove(); var cb=afterSetup; setupOpen=false; afterSetup=null; Promise.resolve(start()).then(function(){ if(cb) cb(); });
        }).catch(function(e){ d.querySelector('.e').textContent=e.message; });
      };
    });
  }

  function localReady(){ return (window.MASMS_LOCAL&&MASMS_LOCAL.ready)?MASMS_LOCAL.ready:Promise.resolve(); }
  function markSynced(h){ try{ if(window.MASMS_LOCAL) MASMS_LOCAL.markSynced(h); }catch(e){} }
  // The server has confirmed this exact copy: only now is it written to this device (write-through, see local-store.js).
  function commitLocal(str,h){ try{ if(window.MASMS_LOCAL&&MASMS_LOCAL.commit&&str) MASMS_LOCAL.commit(str,h); }catch(e){} }
  // SERVER-ONLY (hosted site / Android app, signed in): the school's server holds the only copy and always wins. This device keeps nothing
  // (see local-store.js). When the server cannot be reached the app stops behind a "cannot reach the server" screen instead of working from a
  // stored copy, and resumes by itself the moment the server answers. Standalone offline builds are not affected.
  function serverOnly(){ return !!window.MASMS_ONLINE_ONLY&&!!token; }
  function purgeLocal(){ try{ if(window.MASMS_LOCAL&&MASMS_LOCAL.purge) MASMS_LOCAL.purge(); }catch(e){} }
  var netDown=false, gate=null;
  function paintGate(){
    var on=serverOnly()&&netDown;
    if(!on){ if(gate) gate.style.display='none'; return; }
    if(!gate){
      gate=document.createElement('div'); gate.setAttribute('role','alert');
      gate.style.cssText='display:none;position:fixed;inset:0;z-index:2147483200;background:rgba(10,20,40,.78);align-items:center;justify-content:center;padding:16px;font-family:Inter,sans-serif';
      gate.innerHTML='<div style="background:#fff;color:#152c58;border-radius:14px;padding:22px;width:360px;max-width:100%;display:grid;gap:10px;text-align:center"><b style="font-size:17px">No internet access</b><div style="font-size:14px;line-height:1.5">Connect to internet and try again.</div><button type="button" class="r" style="padding:9px 14px;border:0;background:#1a1aff;color:#fff;border-radius:8px;cursor:pointer;font:600 13px Inter,sans-serif">Try again now</button></div>';
      document.body.appendChild(gate);
      gate.querySelector('.r').onclick=function(){ retryNow(); };
    }
    try{ if(document.activeElement&&document.activeElement.blur) document.activeElement.blur(); }catch(e){}   // no typing behind the screen
    gate.style.display='flex';
  }
  function setNetDown(v){ if(netDown===v) return; netDown=v; paintGate(); }
  function retryNow(){
    if(ready){ seenEpoch=-1; save(); }
    else if(token){ if(retryTimer){ clearTimeout(retryTimer); retryTimer=null; } start(); }
  }
  window.addEventListener('online',function(){ if(netDown) retryNow(); });
  function skipExp(k,v){ return k==='exportedAt'?undefined:v; }
  // ---- Photos are kept apart from the school's data (src/photos.js). In what is uploaded, a photo is a short reference "photo:<id>";
  // the pictures are sent once on their own and fetched back in the background after the data is on screen.
  var refOf=new Map(), dataOf=new Map(), onServer=new Set(), photosOff=false, hydrating=false, sawInline=false;
  var PHOTO_MAX=700000;   // anything bigger stays inside the data
  function isPhoto(v){ return typeof v==='string'&&v.length<=PHOTO_MAX&&v.indexOf('data:image/')===0; }
  function photoRef(v){
    var r=refOf.get(v); if(r) return r;
    var h=2166136261, i=v.length; while(i) h=Math.imul(h^v.charCodeAt(--i),16777619);
    r='photo:'+hash(v).replace(':','-')+'-'+(h>>>0); refOf.set(v,r); dataOf.set(r,v); return r;
  }
  function packText(obj){
    var lists=new WeakSet();   // the studentPhotos maps: every value in them is a photo
    return JSON.stringify(obj,function(k,v){
      if(k==='exportedAt') return undefined;
      if(k==='studentPhotos'&&v&&typeof v==='object') lists.add(v);
      return (!photosOff&&(k==='photo'||lists.has(this))&&isPhoto(v))?photoRef(v):v;
    });
  }
  function packedData(){ return JSON.parse(packText(collectBackupData())); }
  // every place a photo can sit, in the data on screen
  function eachPhoto(fn){
    var seen=new Set();
    function walk(o,isMap){
      if(!o||typeof o!=='object'||seen.has(o)) return; seen.add(o);
      Object.keys(o).forEach(function(k){ var v=o[k];
        if(typeof v==='string'){ if(isMap||k==='photo') fn(o,k,v); }
        else walk(v,k==='studentPhotos');
      });
    }
    // the app's own lists, read directly (no serializing)
    try{ walk(studentPhotos,true); }catch(e){}
    [function(){ return schoolData; },function(){ return students; },function(){ return teachersList; },function(){ return staffList; },function(){ return bomMembers; }]
      .forEach(function(get){ try{ walk(get(),false); }catch(e){} });
  }
  function hydrate(){
    if(hydrating||!token) return Promise.resolve();
    var want=new Set(), changed=false;
    function fill(){ eachPhoto(function(o,k,v){ if(v.indexOf('photo:')!==0) return; var d=dataOf.get(v); if(d){ o[k]=d; changed=true; } else want.add(v); }); }
    fill();
    var list=Array.from(want), at=0;
    function next(){
      if(at>=list.length) return Promise.resolve();
      var ref=list[at++];
      return fetch(API+'/photos/'+ref.slice(6),{headers:{Authorization:'Bearer '+token}})
        .then(function(r){ return r.ok?r.json():null; })
        .then(function(j){ if(j&&j.data){ dataOf.set(ref,j.data); refOf.set(j.data,ref); onServer.add(ref); } })
        .catch(function(){}).then(next);
    }
    if(!list.length){ if(changed) try{ render(); }catch(e){} return Promise.resolve(); }
    hydrating=true;
    return Promise.all([next(),next(),next(),next()]).then(function(){
      fill(); hydrating=false;
      if(changed&&!editing()) try{ render(); }catch(e){}
    });
  }
  setInterval(function(){ if(!document.hidden&&ready) hydrate(); },5000);
  // send the photos the server does not have yet, about 1MB at a time, BEFORE the data that refers to them
  function sendPhotos(str){
    var todo=Array.from(new Set(str.match(/photo:\d+-\d+-\d+/g)||[])).filter(function(r){ return !onServer.has(r)&&dataOf.has(r); });
    function next(){
      if(!todo.length) return Promise.resolve();
      var batch=[], size=0;
      while(todo.length&&(!batch.length||size+dataOf.get(todo[0]).length<1000000)){ var r=todo.shift(); size+=dataOf.get(r).length; batch.push({ id:r.slice(6), data:dataOf.get(r) }); }
      return api('POST','/photos',{ photos:batch }).then(function(){ batch.forEach(function(p){ onServer.add('photo:'+p.id); }); return next(); });
    }
    return next();
  }
  function snapHash(){ lastSnapStr=packText(collectBackupData()); return hash(lastSnapStr); }
  function setBase(str,ver,obj,hv){ baseStr=str; baseVer=ver; baseObj=obj||null; baseHashV=hv||null; try{ if(window.MASMS_LOCAL&&MASMS_LOCAL.saveBase) MASMS_LOCAL.saveBase(str,ver); }catch(e){} }
  // Re-apply this device's marks changes (since the last sync) on top of the cloud copy `r`. Returns the merged data, or null.
  function mergeOnto(base,r){
    var M=window.MASMS_MERGE; if(!M||!base||!r||!r.data) return null;
    try{ return M.apply(JSON.parse(base),packedData(),JSON.parse(JSON.stringify(r.data))); }catch(e){ return null; }
  }
  // Load a merged copy: the screen shows everyone's marks and the next save uploads the combined result.
  function adoptMerged(r,merged){
    var cloudStr=JSON.stringify(r.data,skipExp);
    apply(merged,true); version=r.version||version; lastHash=hash(cloudStr); dirtySince=Date.now(); setBase(cloudStr,version); seenEpoch=-1;
    setState('ok'); toast('Your changes were combined with changes from another device');
    var notes=(window.MASMS_MERGE&&MASMS_MERGE.apply.notes)||[]; if(notes.length){ try{ alert(notes.join('\n')); }catch(e){} }
    setTimeout(save,0);
  }

  // A shared phone or computer may hold another school's data from an earlier sign-in. Never carry it over: wipe it and restart clean.
  function checkSchool(){
    return api('GET','/auth/me').then(function(u){
      if(u.token){ token=u.token; try{ localStorage.setItem(TOKEN_KEY,token); }catch(e){} }   // the server renews a token daily so the device never has to sign in again
      me=u; var prev=null; try{ prev=localStorage.getItem(TENANT_KEY); }catch(e){}
      try{ localStorage.setItem(TENANT_KEY,u.tenant); }catch(e){}
      if(prev&&prev!==u.tenant&&window.MASMS_LOCAL&&MASMS_LOCAL.wipe){
        return MASMS_LOCAL.wipe().then(function(){ location.reload(); return new Promise(function(){}); });   // page reloads; start() runs again with the clean device
      }
    });
  }

  // Every school registered in the app gets its own private cloud space automatically, so its staff can sign in on any phone with no
  // cloud sign-in. Runs on the System Developer's (platform owner's) connected device: after start-up and whenever a school is registered.
  var linking=false;
  var relink=false;
  function linkSchools(){
    // a school registered while another link is in flight is linked as soon as that one ends (not at the 30s retry)
    if(linking){ relink=true; return Promise.resolve(); }
    if(!token||!me||!me.platform) return Promise.resolve();
    flushDeletes(); pullAgentChanges();
    var list=[]; try{ list=(typeof sdSchools!=='undefined'?sdSchools:[]).filter(function(r){ return r&&r.name&&!r.cloudCode; }); }catch(e){}
    if(!list.length) return Promise.resolve();
    var snap; try{ snap=collectBackupData(); }catch(e){ return Promise.resolve(); }
    linking=true; var changed=false, chain=Promise.resolve();
    list.forEach(function(r){
      chain=chain.then(function(){
        var seed={ schoolProfile:(snap.schoolProfiles||{})[r.name]||null, schoolData:(snap.schoolData||{})[r.name]||{}, sdRecord:JSON.parse(JSON.stringify(r)) };
        return api('POST','/schools/link',{ name:r.name, seed:seed }).then(function(j){ if(j&&j.code){ r.cloudCode=j.code; changed=true; } }).catch(function(){});   // a failure is retried at the next start-up
      });
    });
    return chain.then(function(){
      linking=false;
      if(relink){ relink=false; setTimeout(linkSchools,0); }
      if(changed){ try{ if(window.MASMS_DIRTY) MASMS_DIRTY.bump(); }catch(e){} }
      // a school that could not be linked now (signal dropped, server busy) is tried again soon: do not wait for the next start-up
      var pending=0; try{ pending=(typeof sdSchools!=='undefined'?sdSchools:[]).filter(function(r){ return r&&r.name&&!r.cloudCode; }).length; }catch(e){}
      if(pending&&!linkTimer) linkTimer=setTimeout(function(){ linkTimer=null; linkSchools(); },5000);
    });
  }
  var linkTimer=null;

  // Sales agents sign in from their own phones (server: /api/agent/*). What they change there (a school they register or edit, the password
  // they choose) waits on the server as small requests; this System Developer device applies them to the registry and the roster, then
  // confirms. Runs after start-up, after each save and every 30s while the platform owner's device is in use.
  var agentBusy=false, agentLast=0;
  var AG_KEYS=['name','region','county','subCounty','level','enrollment','dor','expiry','principalName','mobile','genderType','boardingStatus','logo'];
  function pullAgentChanges(force){
    if(agentBusy||!token||!me||!me.platform||!ready) return Promise.resolve();
    if(!force&&Date.now()-agentLast<20000) return Promise.resolve();
    agentLast=Date.now(); agentBusy=true;
    return api('GET','/agent/changes').then(function(j){
      var applied=[], dirty=false, linkNeeded=false;
      (j.schools||[]).forEach(function(q){
        var r=q.record||{}, agent=null; try{ agent=(saAgents||[]).find(function(a){ return a.id===q.agentId&&a.status!=='Inactive'; }); }catch(e){}
        if(!agent){ applied.push({ key:q.key, agentId:q.agentId }); return; }   // the agent no longer exists: drop the request
        if(q.op==='edit'){
          var sc=sdSchools.find(function(x){ return x.id===q.schoolId&&x.agentId===q.agentId; });
          if(sc){ AG_KEYS.forEach(function(k){ if(r[k]!==undefined&&k!=='name') sc[k]=r[k]; }); if(r.name&&r.name!==sc.name){ try{ sdRenameInSwitcher(sc.name,r.name); }catch(e){} sc.name=r.name; } dirty=true; }
          applied.push({ key:q.key, agentId:q.agentId });
        } else {
          var id=sdNextId++, rec={ id:id, status:'Active', agentId:q.agentId }; AG_KEYS.forEach(function(k){ if(r[k]!==undefined) rec[k]=r[k]; });
          sdSchools=sdSchools.concat([rec]); dirty=true; linkNeeded=true; applied.push({ key:q.key, agentId:q.agentId, appliedId:id });
        }
      });
      (j.passwords||[]).forEach(function(p){
        var a=null; try{ a=(saAgents||[]).find(function(x){ return x.id===p.agentId; }); }catch(e){}
        if(a&&p.pw&&(a.mustChange===true||!a.pw||!a.pw.h)){ a.pw={ s:p.pw.s, h:p.pw.h }; a.mustChange=false; dirty=true; }
      });
      if(dirty){ try{ sdEnsureSchoolsListed(); }catch(e){} try{ if(window.MASMS_DIRTY) MASMS_DIRTY.bump(); }catch(e){} try{ render(); }catch(e){} }
      var done=applied.length?api('POST','/agent/changes/ack',{ applied:applied }).catch(function(){}):Promise.resolve();
      return done.then(function(){ if(linkNeeded) setTimeout(linkSchools,0); });
    }).catch(function(){}).then(function(){ agentBusy=false; });
  }
  setInterval(function(){ if(!document.hidden) pullAgentChanges(); },30000);

  // A school deleted in the System Developer dashboard is deleted from the server too (its users, saved data and sign-in directory).
  // The deletion is kept in a short list on this device and retried until the server confirms, so one made offline still happens later.
  var DEL_KEY='masmsPendingSchoolDeletes', flushing=false;
  function pendingDeletes(){ try{ var a=JSON.parse(localStorage.getItem(DEL_KEY)||'[]'); return Array.isArray(a)?a:[]; }catch(e){ return []; } }
  function setPending(a){ try{ localStorage.setItem(DEL_KEY,JSON.stringify(a)); }catch(e){} }
  function removeSchool(code,name){
    var a=pendingDeletes(); if(!a.some(function(d){ return d.code===code&&d.name===name; })) a.push({code:code||'',name:name||''}); setPending(a);
    return flushDeletes();
  }
  function flushDeletes(){
    if(flushing||!token||!me||!me.platform) return Promise.resolve();
    var list=pendingDeletes(); if(!list.length) return Promise.resolve();
    flushing=true; var left=[], chain=Promise.resolve();
    list.forEach(function(d){
      chain=chain.then(function(){
        var back=false; try{ back=(typeof sdSchools!=='undefined'?sdSchools:[]).some(function(r){ return r&&((d.code&&r.cloudCode===d.code)||(!d.code&&r.name===d.name)); }); }catch(e){}
        if(back) return;   // registered again since: never delete a school that is registered
        var codeP=d.code?Promise.resolve(d.code):api('GET','/schools').then(function(j){ var t=(j.schools||[]).filter(function(x){ return x.name===d.name; })[0]; return t?t.code:null; });
        return codeP.then(function(code){ if(code) return api('DELETE','/schools/'+encodeURIComponent(code)+'?removed=1'); })
          .catch(function(e){ if(e.status!==404) left.push(d); });   // 404: already gone. Anything else: tried again later
      });
    });
    return chain.then(function(){ flushing=false; setPending(left); if(left.length) setTimeout(flushDeletes,15000); });
  }

  // Server-first start-up. The server's copy is loaded and put on screen; this device's saved copy is only a cache (see local-store.js).
  // If the server cannot be reached (no signal, too slow, error) the cache is used so work can continue, and start-up is retried every 15s
  // until the server answers; changes made meanwhile are then combined with the server's data (or the person chooses), never lost.
  var offlineApplied=false, retryTimer=null, startP=null, REQ_LIMIT=15000;
  // Weak networks (2G / 3G / a poor 4G signal) are slow, not down: every waiting time is stretched by this factor instead of giving up
  // after a time that suits a fast 4G line. It comes from the phone's own connection report when the browser gives one, and grows
  // by itself (up to x4) whenever a request has just run out of time, so the next try waits longer.
  var learnedNet=1;
  function netFactor(){
    var f=1;
    try{
      var c=navigator.connection||navigator.mozConnection||navigator.webkitConnection;
      if(c){
        var t=c.effectiveType;
        if(t==='slow-2g') f=4; else if(t==='2g') f=3.5; else if(t==='3g') f=2.2;
        else if((c.downlink&&c.downlink<1.2)||(c.rtt&&c.rtt>700)) f=2.2;
        if(c.saveData) f=Math.max(f,2);
      }
    }catch(e){}
    return Math.min(4,Math.max(f,Math.min(learnedNet,2)));
  }
  window.MASMS_NETF={ factor:netFactor, slow:function(){ learnedNet=Math.min(4,learnedNet*1.6); } };
  function withLimit(p,ms){
    ms=ms*netFactor();
    return new Promise(function(res,rej){
      var t=setTimeout(function(){ learnedNet=Math.min(4,learnedNet*1.6); var e=new Error('The server did not answer in time'); e.offline=true; rej(e); },ms);
      p.then(function(v){ clearTimeout(t); res(v); },function(e){ clearTimeout(t); rej(e); });
    });
  }
  function LS(){ return window.MASMS_LOCAL||null; }
  function localRelease(){ try{ var l=LS(); if(l&&l.release) l.release(); }catch(e){} }
  function localSettle(){ try{ var l=LS(); if(l&&l.settle) l.settle(); }catch(e){} }
  function start(){
    if(startP) return startP;
    startP=doStart().then(function(){ startP=null; },function(){ startP=null; });
    return startP;
  }
  function doStart(){
    if(!token){ localSettle(); setState('off'); return Promise.resolve(); }
    if(retryTimer){ clearTimeout(retryTimer); retryTimer=null; }
    setState('sync');
    return localReady().then(function(){ if(lastPub===null) lastPub=pubSet(); }).then(function(){ try{ pullTerms(); }catch(e){} return Promise.all([checkSchool(),withLimit(api('GET','/data'),REQ_LIMIT)]); }).then(function(both){ var r=both[1];
      version=r.version||0; setNetDown(false);
      var L=LS();
      // changes this device holds that the server never received: from the saved copy, or made while the server could not be reached
      var unsynced=!!(L&&L.takeUnsynced())&&r.data;
      if(!unsynced&&offlineApplied&&r.data&&L&&L.syncedHash){ try{ unsynced=snapHash()!==L.syncedHash(); }catch(e){} }
      if(unsynced&&L&&L.applyCache) L.applyCache();   // merging (or asking) needs this device's copy in memory; a no-op if it already is
      var baseP=(unsynced&&L&&L.loadBase)?L.loadBase().catch(function(){ return null; }):Promise.resolve(null);
      return baseP.then(function(b){
        var merged=unsynced&&b&&b.json?mergeOnto(b.json,r):null;
        offlineApplied=false;
        if(merged){ ready=true; adoptMerged(r,merged); localRelease(); linkSchools(); return; }
        var keepLocal=unsynced&&
          confirm('This device has changes that were never uploaded to the school\'s server.\n\nOK = keep this device\'s data and upload it\nCancel = replace it with the copy on the server');
        if(r.data&&!keepLocal){ apply(r.data); lastHash=snapHash(); dirtySince=0; markSynced(lastHash); commitLocal(lastSnapStr,lastHash); setBase(lastSnapStr,version); ready=true; setState('ok'); }
        else { if(!r.data&&L&&L.applyCache) L.applyCache(); ready=true; lastHash=''; save(); }
        localRelease();
        if(r.data&&!keepLocal) commitLocal(lastSnapStr,lastHash);   // no-op when server-only; the standalone build still stores it
        if(!unsynced) purgeLocal();   // server-only: nothing from an earlier visit stays on this device (a rescue upload purges after it succeeds)
        linkSchools(); setTimeout(listen,0);
      });
    }).catch(function(e){
      if(e.status===401){ token=null; try{localStorage.removeItem(TOKEN_KEY);}catch(_){} setState('off'); localSettle(); }
      else if(e.status===403){ setState('err'); localSettle(); alert(e.message); }
      else {
        // the server cannot be reached. Server-only: stop behind the "cannot reach the server" screen (no stored copy to work from) and keep trying.
        // Otherwise (standalone/offline build): carry on from this device's saved copy.
        setState('err');
        if(serverOnly()){ localSettle(); setNetDown(true); }
        else { try{ var l=LS(); if(l&&l.applyCache&&l.applyCache()) offlineApplied=true; else localSettle(); }catch(_){ localSettle(); } }
        if(token&&!retryTimer) retryTimer=setTimeout(function(){ retryTimer=null; start(); },15000);
      }
    });
  }


  function toast(msg){
    try{
      var t=document.createElement('div');
      t.textContent=msg;
      t.style.cssText='position:fixed;left:50%;bottom:56px;transform:translateX(-50%);z-index:2147483002;background:#152c58;color:#fff;padding:9px 16px;border-radius:999px;font:600 13px Inter,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.3);max-width:90vw;text-align:center';
      document.body.appendChild(t); setTimeout(function(){ t.remove(); },4000);
    }catch(e){}
  }
  function editing(){ var a=document.activeElement, n=a&&a.tagName; return n==='INPUT'||n==='TEXTAREA'||n==='SELECT'||(a&&a.isContentEditable); }

  // Check whether another device saved newer data; if so load it (or ask, when this device has unsaved changes too).
  // force=true skips the "user is typing" delay.
  function pull(force,known){
    if(!ready||!token||busy||pulling) return Promise.resolve();
    pulling=true;
    // known = the version answer the instant-update listener just received: use it instead of asking the server for it a second time
    return (known&&known.version>0?Promise.resolve(known):api('GET','/data/version')).then(function(m){
      if(!m||!(m.version>version)) return;
      var dirty; try{ dirty=snapHash()!==lastHash; }catch(e){ dirty=false; }
      if(!dirty&&!force&&editing()) return;               // don't redraw the screen under someone who is typing; retry next check
      if(dirty&&!force&&/^portal:/.test(m.updatedBy||'')){ seenEpoch=-1; setTimeout(save,0); return; }   // only learners saved quiz attempts: upload ours; the server keeps both
      var attempt=Promise.resolve(false), replacedMine=false;
      // Server-only: the server always wins. Nothing is merged and nobody is asked; a change made here that the server did not get yet is replaced.
      if(dirty&&serverOnly()){ dirty=false; replacedMine=true; }
      if(dirty&&baseStr&&window.MASMS_MERGE){
        // combine this device's changes with the other device's data instead of asking which copy to keep
        if(editing()) return;   // not under someone who is typing; the next check retries
        setState('sync');
        attempt=api('GET','/data').then(function(r){
          var merged=mergeOnto(baseStr,r);
          if(!merged) return false;   // a true clash (e.g. one device deleted what the other edited): ask below
          adoptMerged(r,merged); return true;
        });
      }
      return attempt.then(function(done){
      if(done) return;
      if(dirty){
        var who=m.updatedBy?(' ('+m.updatedBy+')'):'';
        var useCloud=confirm('Another device'+who+' saved newer data to the school\'s server, and this device also has changes that were not uploaded yet.\n\nOK = load the other device\'s data (this device\'s unsaved changes are replaced)\nCancel = keep this device\'s data and overwrite the copy on the server');
        if(!useCloud){ version=m.version; seenEpoch=-1; return; }   // next save() uploads this device's data on top of the newer version
      }
      setState('sync');
      return api('GET','/data').then(function(r){
        if(!r.data) return;
        apply(r.data,true); version=r.version||m.version; lastHash=snapHash(); dirtySince=0; markSynced(lastHash); commitLocal(lastSnapStr,lastHash); setBase(lastSnapStr,version); seenEpoch=-1;
        setState('ok'); toast(replacedMine?'Another device saved first. Your last change here was not kept: please check and enter it again.':'Updated with the latest saved data'+(r.updatedBy?' (saved by '+r.updatedBy+')':''));
      });
      });
    }).catch(function(e){
      if(e.status===401){ token=null; ready=false; try{localStorage.removeItem(TOKEN_KEY);}catch(_){} setState('off'); }
      else if(state==='sync') setState('err');
    }).then(function(){ pulling=false; if(state==='sync') setState('ok'); });
  }

  // Sign-in directory: when the full school data cannot be uploaded (too big, or the connection drops mid-way), still send the small list of
  // who can sign in, so staff and learners are not locked out. Same fields and limits as src/directory.js on the server.
  function slimRec(r){ if(!r||typeof r!=='object'||Array.isArray(r)) return null; var o={}; Object.keys(r).forEach(function(k){ var v=r[k];
    if(k==='pw'&&v&&typeof v==='object'){ if(typeof v.s==='string'&&typeof v.h==='string') o.pw={s:v.s,h:v.h}; return; }
    if(typeof v==='string'){ if(v.length<=200) o[k]=v; } else if(typeof v==='number'||typeof v==='boolean') o[k]=v;
    else if(Array.isArray(v)&&v.length<=20&&v.every(function(x){ return (typeof x==='string'&&x.length<=200)||typeof x==='number'; })) o[k]=v; }); return o; }
  function slimList(l){ return (Array.isArray(l)?l:[]).map(slimRec).filter(Boolean); }
  function signInDirectory(snap){ var out={ schools:snap.schools||[], schoolData:{}, platform:{ sdSchools:slimList(snap.platform&&snap.platform.sdSchools), saAgents:slimList(snap.platform&&snap.platform.saAgents) } };
    Object.keys(snap.schoolData||{}).forEach(function(n){ var d=snap.schoolData[n]||{}; out.schoolData[n]={ systemUsers:slimList(d.systemUsers), teachersList:slimList(d.teachersList), staffList:slimList(d.staffList), students:slimList(d.students) }; }); return out; }
  // Accounts are saved on the server AT ONCE and on their own: a new user, a changed password or phone number, a new learner. The small
  // sign-in directory is sent as soon as it changes (in parallel with, and not waiting for, the school's big data upload), so the person can
  // sign in from any device the moment the server has it. If the send fails it is retried at the next check until the server confirms.
  var lastDirHash='', dirBusy=false;
  function ensureDirectory(snap){
    if(!token||!ready||dirBusy) return;
    var d, dh; try{ d=signInDirectory(snap); dh=hash(JSON.stringify(d)); }catch(e){ return; }
    if(dh===lastDirHash) return;
    dirBusy=true;
    api('PUT','/directory',{data:d}).then(function(){ lastDirHash=dh; },function(){ seenEpoch=-1; })   // not confirmed: look again next tick
      .then(function(){ dirBusy=false; });
  }
  function sendDirectory(snap){ try{ return api('PUT','/directory',{data:signInDirectory(snap)}).catch(function(){}); }catch(_){ return Promise.resolve(); } }

  // Server-first: the school's server holds the main copy and this device only keeps a cache. If changes made here have not reached the
  // server for a while (no signal, server error, data too big), say so on screen so nobody assumes the work is safe on the server.
  var dirtySince=0, warnBar=null, WARN_AFTER=20000;
  function unsavedNow(){ return !!(token&&ready&&((dirtySince&&Date.now()-dirtySince>WARN_AFTER)||(state==='err'&&dirtySince))); }
  function paintWarn(){
    var on=unsavedNow();
    if(!on){ if(warnBar) warnBar.style.display='none'; return; }
    if(!warnBar){
      warnBar=document.createElement('div'); warnBar.setAttribute('role','alert');
      warnBar.style.cssText='display:none;position:fixed;left:0;right:0;bottom:0;z-index:2147482500;background:#b42318;color:#fff;padding:8px 12px 8px 130px;font:600 12.5px Inter,sans-serif;text-align:center';
      warnBar.textContent='Your latest changes have NOT reached the school\'s server yet. Stay online and keep this page open until the cloud shows "saved".';
      document.body.appendChild(warnBar);
    }
    warnBar.style.display='block';
  }
  setInterval(paintWarn,4000);

  // Patch upload: when the school's data is big and little changed, send only the difference against the copy the server last confirmed.
  // Returns { body, next } or null (no patch module, nothing to build on, small data, or the patch is not much smaller than the data).
  // The server answers { sendFull: true } whenever it cannot apply the patch to exactly that copy; save() then uploads everything.
  function patchPlan(str){
    var P=window.MASMS_PATCH, min=window.MASMS_PATCH_MIN!=null?window.MASMS_PATCH_MIN:PATCH_MIN;
    if(!P||!baseStr||baseVer!==version||!(version>0)||str.length<min||Date.now()<patchOffUntil) return null;
    try{
      if(!baseObj) baseObj=JSON.parse(baseStr);
      if(!baseHashV) baseHashV=P.hash(baseObj);
      var next=JSON.parse(str), node=P.diff(baseObj,next);
      var body={ baseVersion:version, baseHash:baseHashV, hash:P.hash(next), patch:node===undefined?{}:node };
      if(JSON.stringify(body).length>str.length*0.5) return null;
      return { body:body, next:next };
    }catch(e){ return null; }
  }

  // idle=true is the timer path: skip the expensive serialize+hash while nothing has changed since the last check.
  function save(idle){
    if(!ready||!token||busy||pulling) return;
    var D=window.MASMS_DIRTY;
    if(idle===true&&D&&D.epoch===seenEpoch&&Date.now()-seenAt<D.RECHECK) return;
    var ep=D?D.epoch:-1, snap, str; try{ snap=collectBackupData(); str=packText(snap); }catch(e){ return; }
    var h=hash(str);
    seenEpoch=ep; seenAt=Date.now();
    ensureDirectory(snap);   // accounts first: do not wait for the big upload
    if(h===lastHash){ dirtySince=0; return; }
    if(!dirtySince) dirtySince=Date.now();   // this device holds changes the server has not received yet
    busy=true; setState('sync');
    var base=version, uploaded=false, plan=patchPlan(str);
    var full=function(){ var big=str.length>=PROG_MIN; if(big) setPct(0); return api('PUT','/data',{data:JSON.parse(str),baseVersion:version},big?setPct:undefined); };
    var sent=sendPhotos(str).then(function(){ return plan?api('POST','/data/patch',plan.body).then(function(r){
      if(r&&!r.sendFull&&typeof r.version==='number'){ patchMiss=0; r.patched=true; return r; }
      if(++patchMiss>=3){ patchMiss=0; patchOffUntil=Date.now()+600000; }   // the server keeps refusing patches (e.g. its copy differs): stop trying for 10 min
      return full();   // sendFull: the server could not apply it to its copy (someone saved since, other content): upload everything, as before
    },function(e){
      if(e.status===404||e.status===405) patchOffUntil=Date.now()+3600000;    // an older server without the patch route
      if(e.status===400||e.status===404||e.status===405||e.status===413||e.status===422) return full();
      throw e;   // no signal / server error / signed out: handled below exactly like a failed full upload
    }):full(); },function(e){
      // a server without photo storage: keep photos inside the data, as before
      if(e.status===404){ photosOff=true; resave=true; }
      throw e;
    });
    sent.then(function(r){ uploaded=true; setNetDown(false); purgeLocal(); version=r.merged?base:r.version; lastHash=h; dirtySince=0; markSynced(h); if(r.merged) baseVer=-1; else { setBase(str,version,r.patched?plan.next:null,r.patched?plan.body.hash:null); commitLocal(str,h); } setState('ok'); linkSchools(); })   // merged: the server added learners' attempts (its copy no longer equals ours: no patch on it), so the next check loads them
      .catch(function(e){
        seenEpoch=-1;   // upload failed: retry on the next tick even if nothing else changes
        if(e.status===409){ busy=false; pull(true); }   // another device saved first: pull() loads it or lets the user choose
        else if(e.status===401){ token=null; setState('off'); }
        else{ setState('err'); if(!(e.status>=400&&e.status<500)) setNetDown(true);   /* no signal / server error only: a refused request (too big, suspended) is not a lost connection */ sendDirectory(snap); if(e.status===413&&!window.__tooBigShown){ window.__tooBigShown=1; try{ toast('The school data is too big to upload (server limit 4 MB), so other devices will not get the full records yet. Sign-in still works. Remove or shrink photos, then the data uploads by itself.'); }catch(_){} } }
      }).then(function(){
        busy=false;
        // An edit was made while this upload was running: send it right now instead of waiting for the next timer tick.
        // Only after a successful upload; on failure the 3s timer retries, so an outage is not hammered.
        var again=resave; resave=false;
        if(again&&uploaded&&!document.hidden){ seenEpoch=-1; save(true); }
      });
  }


  // ---- Account panel: who is signed in, change password, manage this school's users, (platform owner) manage schools ----
  function esc(t){ return String(t==null?'':t).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];}); }
  var BTN='padding:8px 14px;border:1px solid #cfd8ea;background:#fff;border-radius:8px;cursor:pointer;font:600 13px Inter,sans-serif';
  var BTN1='padding:8px 14px;border:0;background:#1a1aff;color:#fff;border-radius:8px;cursor:pointer;font:600 13px Inter,sans-serif';
  var INP='padding:9px;border:1px solid #cfd8ea;border-radius:8px;font:13px Inter,sans-serif;width:100%;box-sizing:border-box';
  function modal(html){
    var d=document.createElement('div');
    d.style.cssText='position:fixed;inset:0;background:rgba(10,20,40,.55);z-index:2147483001;display:flex;align-items:center;justify-content:center;font-family:Inter,sans-serif;padding:12px';
    d.innerHTML='<div style="background:#fff;border-radius:14px;padding:20px;width:560px;max-width:100%;max-height:90vh;overflow:auto;display:grid;gap:12px;color:#152c58">'+html+'</div>';
    d.addEventListener('click',function(e){ if(e.target===d) d.remove(); });
    document.body.appendChild(d); return d;
  }
  function msg(d,t,bad){ var m=d.querySelector('.msg'); if(m){ m.textContent=t||''; m.style.color=bad?'#d63a3a':'#1a9b5a'; } }
  function ask(label,type){ var v=prompt(label); return v; }

  function openAccount(){
    var u=me||{username:'',tenantName:'',role:''};
    var admin=u.role==='admin'||u.platform;
    var d=modal('<div style="display:flex;justify-content:space-between;align-items:center;gap:8px"><b style="font-size:17px">Cloud account</b><button type="button" class="x" style="'+BTN+'">Close</button></div>'+
      '<div style="font-size:14px;line-height:1.6">Signed in as <b>'+esc(u.username)+'</b> · '+(u.platform?'platform owner':esc(u.role))+'<br>School: <b>'+esc(u.tenantName||u.tenant||'')+'</b><br><span style="color:#6b7a99">'+esc(window.MASMS_CLOUD.label())+'</span></div>'+
      '<div style="display:flex;flex-wrap:wrap;gap:8px"><button type="button" class="sync" style="'+BTN1+'">Sync now</button><button type="button" class="pw" style="'+BTN+'">Change my password</button>'+
      (admin?'<button type="button" class="users" style="'+BTN+'">Users of this school</button>':'')+
      (u.platform?'<button type="button" class="schools" style="'+BTN+'">All schools</button>':'')+
      '<button type="button" class="out" style="'+BTN+';color:#d63a3a">Sign out</button></div><div class="msg" style="font-size:13px;min-height:16px"></div>');
    d.querySelector('.x').onclick=function(){ d.remove(); };
    d.querySelector('.sync').onclick=function(){ msg(d,'Syncing…'); window.MASMS_CLOUD.syncNow().then(function(){ msg(d,'Up to date.'); }); };
    d.querySelector('.out').onclick=function(){ if(confirm('Sign out of cloud sync on this device?')){ d.remove(); signOut(); } };
    d.querySelector('.pw').onclick=function(){
      var cur=prompt('Current password:'); if(cur==null) return;
      var nw=prompt('New password (8+ characters):'); if(nw==null) return;
      api('POST','/auth/password',{current:cur,password:nw}).then(function(){ msg(d,'Password changed.'); }).catch(function(e){ msg(d,e.message,true); });
    };
    if(admin) d.querySelector('.users').onclick=function(){ d.remove(); openUsers(null); };
    if(u.platform) d.querySelector('.schools').onclick=function(){ d.remove(); openSchools(); };
  }

  function openUsers(tenant){
    api('GET','/users'+(tenant?'?tenant='+encodeURIComponent(tenant):'')).then(function(r){
      var rows=r.users.map(function(x){
        var self=me&&x.username===me.username;
        return '<tr><td style="padding:6px 8px">'+esc(x.username)+(self?' <i>(you)</i>':'')+'</td><td style="padding:6px 8px">'+esc(x.platform?'platform owner':x.role)+'</td><td style="padding:6px 8px;text-align:right;white-space:nowrap">'+
          '<button type="button" data-pw="'+esc(x.username)+'" style="'+BTN+'">Reset password</button> '+(self?'':'<button type="button" data-rm="'+esc(x.username)+'" style="'+BTN+';color:#d63a3a">Remove</button>')+'</td></tr>';
      }).join('');
      var d=modal('<div style="display:flex;justify-content:space-between;align-items:center"><b style="font-size:17px">Users · '+esc(r.tenant)+'</b><button type="button" class="x" style="'+BTN+'">Close</button></div>'+
        '<div style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:13px">'+rows+'</table></div>'+
        '<form class="add" style="display:grid;grid-template-columns:1fr 1fr auto auto;gap:8px;align-items:center"><input name="u" placeholder="New username" autocomplete="off" style="'+INP+'"><input name="p" placeholder="Password (8+ chars)" autocomplete="new-password" style="'+INP+'"><select name="r" style="'+INP+';width:auto"><option value="staff">staff</option><option value="admin">admin</option></select><button style="'+BTN1+'">Add</button></form>'+
        '<div class="msg" style="font-size:13px;min-height:16px"></div><div style="font-size:12px;color:#6b7a99">Staff sign in to the cloud with these details, then use the school\'s own app login inside.</div>');
      d.querySelector('.x').onclick=function(){ d.remove(); };
      d.querySelector('.add').onsubmit=function(ev){ ev.preventDefault(); var f=ev.target;
        api('POST','/auth/register',{username:f.u.value,password:f.p.value,role:f.r.value,tenant:tenant||undefined}).then(function(){ d.remove(); openUsers(tenant); }).catch(function(e){ msg(d,e.message,true); }); };
      d.querySelectorAll('[data-rm]').forEach(function(b){ b.onclick=function(){ var n=b.getAttribute('data-rm'); if(!confirm('Remove '+n+'? They will be signed out and cannot sign in again.')) return;
        api('DELETE','/users/'+encodeURIComponent(n)).then(function(){ d.remove(); openUsers(tenant); }).catch(function(e){ msg(d,e.message,true); }); }; });
      d.querySelectorAll('[data-pw]').forEach(function(b){ b.onclick=function(){ var n=b.getAttribute('data-pw'); var np=prompt('New password for '+n+' (8+ characters):'); if(np==null) return;
        api('PUT','/users/'+encodeURIComponent(n)+'/password',{password:np}).then(function(){ msg(d,'Password reset for '+n+'.'); }).catch(function(e){ msg(d,e.message,true); }); }; });
    }).catch(function(e){ alert(e.message); });
  }

  function forgetRegistered(code,name){
    if(typeof sdSchools==='undefined') return;
    var gone=sdSchools.filter(function(s){ return s.cloudCode?s.cloudCode===code:s.name===name; }); if(!gone.length) return;
    sdSchools=sdSchools.filter(function(s){ return gone.indexOf(s)<0; });
    gone.forEach(function(s){ if(typeof removeSchool==='function'&&schools.indexOf(s.name)>=0) removeSchool(s.name); });
    if(typeof render==='function') render();
  }

  function openSchools(){
    api('GET','/schools').then(function(r){
      var rows=r.schools.map(function(x){
        return '<tr><td style="padding:6px 8px"><b>'+esc(x.name)+'</b><br><span style="color:#6b7a99">code: '+esc(x.code)+'</span></td><td style="padding:6px 8px">'+x.users+' users<br><span style="color:#6b7a99">'+(x.lastSaved?'saved '+esc(new Date(x.lastSaved).toLocaleString()):'no data yet')+'</span></td>'+
          '<td style="padding:6px 8px">'+'<span style="color:'+(x.status==='Active'?'#1a8a4a':'#d63a3a')+'"><b>'+esc(x.status||'')+'</b></span></td>'+
          '<td style="padding:6px 8px;text-align:right;white-space:nowrap"><button type="button" data-u="'+esc(x.code)+'" style="'+BTN+'">Users</button> <button type="button" data-t="'+esc(x.code)+'" data-a="'+(x.active?1:0)+'" style="'+BTN+(x.active?';color:#d63a3a':'')+'">'+(x.active?'Suspend':'Restore')+'</button>'+(x.canDelete||x.deletable?' <button type="button" data-del="'+esc(x.code)+'" data-n="'+esc(x.name)+'" data-l="'+(x.deletable?0:1)+'" style="'+BTN+';color:#d63a3a">Delete</button>':'')+'</td></tr>';
      }).join('');
      var d=modal('<div style="display:flex;justify-content:space-between;align-items:center"><b style="font-size:17px">Schools on this server</b><button type="button" class="x" style="'+BTN+'">Close</button></div>'+
        '<div style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:13px">'+rows+'</table></div>'+
        '<form class="add" style="display:grid;gap:8px;border-top:1px solid #e3e9f5;padding-top:12px"><b style="font-size:14px">Add a school</b><input name="n" placeholder="School name" style="'+INP+'"><div style="display:grid;grid-template-columns:1fr 1fr;gap:8px"><input name="u" placeholder="Admin username" autocomplete="off" style="'+INP+'"><input name="p" placeholder="Admin password (8+ chars)" autocomplete="new-password" style="'+INP+'"></div><button style="'+BTN1+'">Create school</button></form>'+
        '<div class="msg" style="font-size:13px;min-height:16px"></div><div style="font-size:12px;color:#6b7a99">Each school has its own private data and users. Give the new admin their username and password; they add their own staff.</div>');
      d.querySelector('.x').onclick=function(){ d.remove(); };
      d.querySelector('.add').onsubmit=function(ev){ ev.preventDefault(); var f=ev.target;
        api('POST','/schools',{name:f.n.value,adminUsername:f.u.value,adminPassword:f.p.value}).then(function(){ d.remove(); openSchools(); }).catch(function(e){ msg(d,e.message,true); }); };
      d.querySelectorAll('[data-u]').forEach(function(b){ b.onclick=function(){ d.remove(); openUsers(b.getAttribute('data-u')); }; });
      d.querySelectorAll('[data-del]').forEach(function(b){ b.onclick=function(){ var n=b.getAttribute('data-n');
        var code=b.getAttribute('data-del'), listed=b.getAttribute('data-l')==='1';
        if(!listed){ if(!confirm('Delete "'+n+'" from the server? It is not in the list of registered schools. Its users, saved data and sign-in details are removed permanently.')) return; }
        else {
          var typed=prompt('Permanently delete "'+n+'"? Its users, saved data and sign-in details are removed from the server, and it is removed from your registered schools. This cannot be undone.\n\nType the school name to confirm:');
          if(typed==null) return;
          if(typed.trim().toLowerCase()!==n.trim().toLowerCase()){ msg(d,'The name did not match. Nothing was deleted.',true); return; }
        }
        api('DELETE','/schools/'+encodeURIComponent(code)+(listed?'?removed=1':'')).then(function(){ forgetRegistered(code,n); d.remove(); openSchools(); }).catch(function(e){ msg(d,e.message,true); }); }; });
      d.querySelectorAll('[data-t]').forEach(function(b){ b.onclick=function(){ var on=b.getAttribute('data-a')==='1';
        if(on&&!confirm('Suspend this school? Nobody there can sign in or sync until you restore it. Their data is kept.')) return;
        api('PATCH','/schools/'+encodeURIComponent(b.getAttribute('data-t')),{active:!on}).then(function(){ d.remove(); openSchools(); }).catch(function(e){ msg(d,e.message,true); }); }; });
    }).catch(function(e){ alert(e.message); });
  }

  document.addEventListener('DOMContentLoaded',function(){ document.body.appendChild(pill); paint(); start(); });
  // a release (publish) made on this device is uploaded straight away
  (function(){
    var r=window.render;
    if(typeof r==='function'&&!r.__pubWrapped){
      var w=function(){
        var out=r.apply(this,arguments);
        try{
          var now=pubSet();
          if(lastPub===null) lastPub=now;
          else if(pubChanged(lastPub,now)){ lastPub=now; if(ready&&token){ seenEpoch=-1; setTimeout(function(){ save(); },0); } }
        }catch(e){}
        return out;
      };
      w.__pubWrapped=true; w.__dirtyWrapped=r.__dirtyWrapped; window.render=w;
    }
  })();
  // any other change: upload immediately. The listener runs in the capture phase, i.e. before the app's own handler has applied the
  // edit, so the save is deferred to the next task (setTimeout 0), and the events of one gesture share a single save. If an upload is
  // already running, the edit is remembered (resave) and goes out as soon as that upload finishes.
  var quickT=null, resave=false;
  function quickSave(){
    if(busy){ resave=true; return; }
    if(quickT) return;
    quickT=setTimeout(function(){ quickT=null; if(document.hidden) return; if(busy){ resave=true; return; } save(true); },0);
  }
  ['input','change','click','keyup'].forEach(function(t){ document.addEventListener(t,quickSave,true); });
  setInterval(function(){ if(!document.hidden) save(true); },3000);       // upload this device's changes (cheap when nothing changed: see MASMS_DIRTY)
  // Weak or metered connection (Data Saver on, or 2G): every periodic check runs half as often. Saving the person's own work is never delayed.
  function slowNet(){ try{ var c=navigator.connection; return !!(c&&(c.saveData||/(^|-)2g$/.test(c.effectiveType||''))); }catch(e){ return false; } }
  var listenOkAt=0, pullTick=0;
  setInterval(function(){                                                  // safety net: download other devices' changes
    if(document.hidden) return;
    // the instant-update listener below is answering normally, so it already delivers other devices' changes: skip the redundant check
    if(Date.now()-listenOkAt<45000) return;
    if(slowNet()&&(pullTick++&1)) return;
    pull();
  },15000);
  // Instant updates: keep one request open to the server (/api/data/wait). The moment the live page, the app or any other device saves,
  // the answer comes back and this device loads the change at once. If the server has no such route or the connection drops, the
  // 15s poll above keeps working and this loop backs off and retries.
  var listening=false, listenFails=0, listenOff=false;
  function listen(){
    if(listening||listenOff) return;
    if(!ready||!token||document.hidden) return;
    listening=true; var t0=Date.now();
    var ctl=typeof AbortController==='function'?new AbortController():null, to=ctl&&setTimeout(function(){ ctl.abort(); },20000);
    fetch(API+'/data/wait?since='+version,{headers:{Authorization:'Bearer '+token},cache:'no-store',signal:ctl?ctl.signal:undefined})
      .then(function(r){
        if(r.status===404){ listenOff=true; throw new Error('no wait route'); }
        if(r.status===401){ throw new Error('unauthorised'); }
        if(!r.ok) throw new Error('HTTP '+r.status);
        return r.json();
      })
      .then(function(m){
        listenFails=0;
        if(Date.now()-t0>=800) listenOkAt=Date.now();   // only a request the server really held open proves instant updates work (a proxy that answers at once does not)
        if(m&&m.version>version){
          return pull(false,m).then(function(){ return m.version>version?new Promise(function(res){ setTimeout(res,3000); }):0; });   // still behind (someone is typing): wait before asking again
        }
        // answered at once with nothing new (a proxy that does not hold requests open): do not spin, ask again in a few seconds
        if(Date.now()-t0<800) return new Promise(function(res){ setTimeout(res,5000); });
      })
      .catch(function(){ listenFails++; return new Promise(function(res){ setTimeout(res,Math.min(30000,2000*listenFails)); }); })
      .then(function(){ if(to) clearTimeout(to); listening=false; setTimeout(listen,0); });
  }
  setInterval(listen,5000);   // (re)starts the loop after sign-in, after the app was hidden, or after a failure
  window.MASMS_LISTEN=listen;
  // The academic term calendar is set by the System Developer and applies to every school: fetch it now and then, no sign-in needed.
  function pullTerms(){
    if(!token) return;
    api('GET','/platform/terms').then(function(t){ if(t&&t.termDates&&typeof applyPlatformTerms==='function') applyPlatformTerms(t.termDates); }).catch(function(){});
  }
  setInterval(function(){ if(!document.hidden) pullTerms(); },300000);   // the term calendar rarely changes: every 5 min (it is also fetched at start-up and when the connection returns)
  window.addEventListener('online',pullTerms);
  setTimeout(pullTerms,3000);
  window.MASMS_PULL_TERMS=pullTerms;
  document.addEventListener('visibilitychange',function(){ if(document.hidden) save(); else { if(!ready&&token) start(); pull(); listen(); } });
  window.addEventListener('focus',function(){ pull(); });
  window.addEventListener('online',function(){ if(!ready&&token){ start(); return; } pull(true).then(function(){ save(); }); });
})();
