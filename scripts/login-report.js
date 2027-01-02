// Sends each sign-in record to the server (kept and retried while offline) and brings all of them into the Login Monitor.
(function(){
  var Q = 'masmsLoginQueue', record = window.recordLoginAudit;
  if(typeof record !== 'function') return;
  function load(){ try{ return JSON.parse(localStorage.getItem(Q)) || []; }catch(e){ return []; } }
  function save(q){ try{ localStorage.setItem(Q, JSON.stringify(q.slice(-200))); }catch(e){} }
  var busy = false;
  function flush(){
    var q = load(); if(busy || !q.length) return; busy = true;
    var x = q[0], full = loginAuditLog.find(function(e){ return e.id === x.id; }) || x;   // the latest copy has the location
    fetch('/api/login-log', { method:'POST', headers:{ 'Content-Type':'application/json' }, body: JSON.stringify(full), keepalive: true })
      .then(function(r){ busy = false; if(r.ok || r.status === 400){ save(load().filter(function(e){ return e.id !== x.id; })); flush(); } })
      .catch(function(){ busy = false; });
  }
  window.recordLoginAudit = function(){
    var entry = record.apply(this, arguments);
    save(load().concat(entry)); setTimeout(flush, 6000);   // leave time for the GPS point
    return entry;
  };
  function pull(){
    var t = null; try{ t = localStorage.getItem('masmsCloudToken'); }catch(e){}
    if(!t || !isLoggedIn || active !== 'sysdev' || sdMainTab !== 'logins') return;
    fetch('/api/login-log', { headers:{ Authorization:'Bearer ' + t } }).then(function(r){ return r.ok ? r.json() : null; }).then(function(j){
      if(!j) return;
      var have = new Set(loginAuditLog.map(function(e){ return e.id; })), add = j.entries.filter(function(e){ return !have.has(e.id); });
      if(!add.length) return;
      loginAuditLog = loginAuditLog.concat(add).sort(function(a, b){ return String(a.at).localeCompare(String(b.at)); });
      persistLoginAudit(); render();
    }).catch(function(){});
  }
  setInterval(function(){ flush(); pull(); }, 10000);
  window.addEventListener('online', flush); flush();
})();
