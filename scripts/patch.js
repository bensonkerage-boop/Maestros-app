/* MASMS patch upload: a small description of what changed between two copies of the school's data, shared by the device and the server.
   The school is one big snapshot (hundreds of KB, up to 4 MB). A device that changed one mark used to upload all of it. Now it sends
   only the difference, built against the copy the server last confirmed, and the server applies it to its own copy of that same version.

     diff(base, next)  -> patch, or undefined when the two are equal (device)
     apply(base, patch) -> new data (server). Copy-on-write: `base` is never touched, so the server's cached copy stays valid
                           until the save succeeds. Throws when the patch does not fit `base` (the caller then asks for a full upload).
     hash(data)        -> integrity hash of a copy. The device sends the hash of the base it built the patch on and of the result it
                           expects; the server accepts the patch only when its own copy and its own result give the same two hashes.

   The hash ignores key order and every `exportedAt` (a per-save timestamp, like the app's own sync copy ignores it) and keys whose
   value is an empty object, because MongoDB's "minimize" drops those when a document is first created, so a copy read back from the
   database and the copy the device holds would otherwise differ.

   Patch format. A patch is a node; a node is one of
     { r: value }                                   replace the whole value
     { o: { key: node }, x: [key] }                 object: edit / add keys (o), delete keys (x)
     { l: length, c: { index: node } }              array edited by position: edits and appended items in c, cut to `length`
     { k: field, m: [[id, node]], n: [record], x: [id], s: [id] }
                                                    array of records identified by `field` (id): edit (m), add (n), delete (x),
                                                    and the full order of ids (s) only when the new order is not "old order + new records"
   Same ES5 style as the other device scripts (they run in old Android WebViews). */
(function(root, factory){
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MASMS_PATCH = api;
})(typeof window !== 'undefined' ? window : this, function(){
  'use strict';
  var hasOwn = Object.prototype.hasOwnProperty;
  var IGNORE = 'exportedAt';
  var MAX_LEN = 1000000;

  function isObj(v){ return v !== null && typeof v === 'object' && !Array.isArray(v); }
  function bad(msg){ var e = new Error('patch does not fit: ' + msg); e.isPatchError = true; throw e; }
  // `o[k] = v` would change the prototype when k is "__proto__" (JSON.parse makes that an ordinary key): always define it as data
  function setOwn(o, k, v){
    if (k === '__proto__') Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
    else o[k] = v;
  }
  function copyObj(v){ var o = {}, ks = Object.keys(v); for (var i = 0; i < ks.length; i++) setOwn(o, ks[i], v[ks[i]]); return o; }

  // ---- integrity hash ------------------------------------------------------------------------------------------------------
  function emptyObj(v){
    if (!isObj(v)) return false;
    var ks = Object.keys(v);
    for (var i = 0; i < ks.length; i++) { var k = ks[i]; if (k === IGNORE || v[k] === undefined) continue; if (!emptyObj(v[k])) return false; }
    return true;
  }
  // 53-bit hash (two 32-bit lanes) over a canonical walk of the data: sorted keys, length-prefixed strings. Not a security feature:
  // it tells "the same data" from "different data" so a patch is never applied to a copy that is not the one it was made against.
  function hash(value){
    var h1 = 0xdeadbeef | 0, h2 = 0x41c6ce57 | 0, n = 0;
    function feed(s){ var L = s.length; for (var i = 0; i < L; i++) { var c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); } n += L; }
    function walk(x){
      var t = typeof x, i;
      if (x === null || t === 'undefined' || t === 'function') { feed('n'); return; }
      if (t === 'string') { feed('s' + x.length + ':'); feed(x); return; }
      if (t === 'number') { feed('d' + x + ';'); return; }
      if (t === 'boolean') { feed(x ? 't' : 'f'); return; }
      if (Array.isArray(x)) { feed('[' + x.length + ':'); for (i = 0; i < x.length; i++) walk(x[i]); feed(']'); return; }
      var ks = [], all = Object.keys(x);
      for (i = 0; i < all.length; i++) { var k = all[i]; if (k !== IGNORE && x[k] !== undefined && !emptyObj(x[k])) ks.push(k); }
      ks.sort();
      feed('{' + ks.length + ':');
      for (i = 0; i < ks.length; i++) { feed(ks[i].length + ':'); feed(ks[i]); walk(x[ks[i]]); }
      feed('}');
    }
    walk(value);
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507); h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507); h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    var hex = function(v){ return ('00000000' + (v >>> 0).toString(16)).slice(-8); };
    return hex(h2) + hex(h1) + ':' + n;
  }

  // ---- diff ------------------------------------------------------------------------------------------------------------------
  // A field that identifies the records of both lists: present on every record, a string (or a number) of one type, unique.
  var KEY_PREF = ['id', 'admissionNumber', 'receiptNo', 'voucherNo', 'code', 'regNumber', 'regPrefix', 'adm', 'no', 'key'];
  function uniqueType(list, f){
    if (!list.length) return 'empty';
    var seen = Object.create(null), type = null;
    for (var i = 0; i < list.length; i++) {
      var r = list[i];
      if (!isObj(r) || !hasOwn.call(r, f)) return null;
      var t = typeof r[f];
      if (t !== 'string' && t !== 'number') return null;
      if (type === null) type = t; else if (type !== t) return null;
      var s = String(r[f]);
      if (seen[s]) return null;
      seen[s] = 1;
    }
    return type;
  }
  function pickKey(a, b){
    var first = isObj(b[0]) ? b[0] : (isObj(a[0]) ? a[0] : null);
    if (!first) return null;
    var cands = KEY_PREF.slice(), own = Object.keys(first);
    for (var i = 0; i < own.length && cands.length < 14; i++) if (cands.indexOf(own[i]) < 0) cands.push(own[i]);
    for (var j = 0; j < cands.length; j++) {
      var f = cands[j];
      if (!hasOwn.call(first, f)) continue;
      var ta = uniqueType(a, f); if (!ta) continue;
      var tb = uniqueType(b, f); if (!tb) continue;
      if (ta === 'empty' || tb === 'empty' || ta === tb) return f;
    }
    return null;
  }

  function diff(a, b){
    if (a === b) return undefined;
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return { r: b };
    var aa = Array.isArray(a);
    if (aa !== Array.isArray(b)) return { r: b };
    return aa ? diffArray(a, b) : diffObject(a, b);
  }
  function diffObject(a, b){
    var o = null, x = null, i, k, d, kb = Object.keys(b), ka = Object.keys(a);
    for (i = 0; i < kb.length; i++) {
      k = kb[i];
      if (!hasOwn.call(a, k)) { if (!o) o = {}; setOwn(o, k, { r: b[k] }); }
      else { d = diff(a[k], b[k]); if (d !== undefined) { if (!o) o = {}; setOwn(o, k, d); } }
    }
    for (i = 0; i < ka.length; i++) if (!hasOwn.call(b, ka[i])) { if (!x) x = []; x.push(ka[i]); }
    if (!o && !x) return undefined;
    var node = {}; if (o) node.o = o; if (x) node.x = x;
    return node;
  }
  function diffArray(a, b){
    var f = a.length + b.length > 1 ? pickKey(a, b) : null;
    if (f) return diffKeyed(a, b, f);
    var c = null, cnt = 0, m = Math.min(a.length, b.length), i, d;
    for (i = 0; i < m; i++) { d = diff(a[i], b[i]); if (d !== undefined) { if (!c) c = {}; c[i] = d; cnt++; } }
    for (i = m; i < b.length; i++) { if (!c) c = {}; c[i] = { r: b[i] }; cnt++; }
    if (!cnt && a.length === b.length) return undefined;
    if (cnt > 3 && cnt * 2 > b.length) return { r: b };      // most of the list moved or changed: sending it whole is smaller
    var node = { l: b.length }; if (c) node.c = c;
    return node;
  }
  function diffKeyed(a, b, f){
    var at = Object.create(null), kept = Object.create(null), i, id, s, r;
    for (i = 0; i < a.length; i++) at[String(a[i][f])] = i;
    var m = [], n = [], x = [], ids = [], d;
    for (i = 0; i < b.length; i++) {
      r = b[i]; id = r[f]; s = String(id); ids.push(id);
      if (s in at) { kept[s] = 1; d = diff(a[at[s]], r); if (d !== undefined) m.push([id, d]); }
      else n.push(r);
    }
    for (i = 0; i < a.length; i++) if (!kept[String(a[i][f])]) x.push(a[i][f]);
    // the order the server rebuilds by itself: the old records that stay, then the new ones in the order given
    var natural = [];
    for (i = 0; i < a.length; i++) if (kept[String(a[i][f])]) natural.push(a[i][f]);
    for (i = 0; i < n.length; i++) natural.push(n[i][f]);
    var same = natural.length === ids.length;
    for (i = 0; same && i < ids.length; i++) if (natural[i] !== ids[i]) same = false;
    if (!m.length && !n.length && !x.length && same) return undefined;
    var node = { k: f };
    if (m.length) node.m = m; if (n.length) node.n = n; if (x.length) node.x = x; if (!same) node.s = ids;
    return node;
  }

  // ---- apply (copy-on-write: only the objects and lists on the path to a change are copied; everything else is shared) --------
  function applyNode(v, node){
    if (!isObj(node)) bad('node');
    if (hasOwn.call(node, 'r')) return node.r;
    if (node.k !== undefined) return applyKeyed(v, node);
    if (node.l !== undefined) return applyIndexed(v, node);
    return applyObject(v, node);
  }
  function plainEdit(n){ return isObj(n) && !hasOwn.call(n, 'r') && n.k === undefined && n.l === undefined; }
  function applyObject(v, node){
    if (!isObj(v)) bad('object expected');
    var out = copyObj(v), i, k;
    var x = node.x;
    if (x !== undefined) {
      if (!Array.isArray(x)) bad('x');
      for (i = 0; i < x.length; i++) { if (typeof x[i] !== 'string') bad('x key'); delete out[x[i]]; }   // already gone (e.g. an empty object the database dropped): fine
    }
    var o = node.o;
    if (o !== undefined) {
      if (!isObj(o)) bad('o');
      var ks = Object.keys(o);
      for (i = 0; i < ks.length; i++) {
        k = ks[i];
        var cur = hasOwn.call(out, k) ? out[k] : undefined;
        if (cur === undefined && plainEdit(o[k])) cur = {};   // an empty object the database dropped
        setOwn(out, k, applyNode(cur, o[k]));
      }
    }
    return out;
  }
  function applyIndexed(v, node){
    if (!Array.isArray(v)) bad('list expected');
    var l = node.l, c = node.c, i, ks = [];
    if (typeof l !== 'number' || l < 0 || l !== Math.floor(l) || l > MAX_LEN) bad('length');
    if (c !== undefined) { if (!isObj(c)) bad('c'); ks = Object.keys(c); }
    if (l > v.length && ks.length < l - v.length) bad('missing items');
    var out = v.slice(0, Math.min(l, v.length));
    for (i = 0; i < ks.length; i++) {
      var idx = Number(ks[i]);
      if (!(idx >= 0 && idx < l && idx === Math.floor(idx))) bad('index');
      out[idx] = applyNode(idx < v.length ? v[idx] : undefined, c[ks[i]]);
    }
    for (i = v.length; i < l; i++) if (out[i] === undefined) bad('hole');
    return out;
  }
  function applyKeyed(v, node){
    if (!Array.isArray(v)) bad('list expected');
    var f = node.k, i, s, r, pair;
    if (typeof f !== 'string' || !f) bad('key field');
    var at = Object.create(null);
    for (i = 0; i < v.length; i++) {
      r = v[i];
      if (!isObj(r) || !hasOwn.call(r, f)) bad('record without ' + f);
      s = String(r[f]);
      if (s in at) bad('duplicate ' + f);
      at[s] = i;
    }
    var gone = Object.create(null), cur = v.slice(), x = node.x, m = node.m, n = node.n;
    if (x !== undefined) { if (!Array.isArray(x)) bad('x'); for (i = 0; i < x.length; i++) { s = String(x[i]); if (!(s in at)) bad('unknown ' + f); gone[s] = 1; } }
    if (m !== undefined) {
      if (!Array.isArray(m)) bad('m');
      for (i = 0; i < m.length; i++) {
        pair = m[i];
        if (!Array.isArray(pair) || pair.length !== 2) bad('m entry');
        s = String(pair[0]);
        if (!(s in at) || gone[s]) bad('unknown ' + f);
        cur[at[s]] = applyNode(cur[at[s]], pair[1]);
      }
    }
    var out = [];
    for (i = 0; i < cur.length; i++) if (!gone[String(v[i][f])]) out.push(cur[i]);
    if (n !== undefined) {
      if (!Array.isArray(n)) bad('n');
      var added = Object.create(null);
      for (i = 0; i < n.length; i++) {
        r = n[i];
        if (!isObj(r) || !hasOwn.call(r, f)) bad('new record without ' + f);
        s = String(r[f]);
        if ((s in at) || added[s]) bad('record exists');
        added[s] = 1; out.push(r);
      }
    }
    if (node.s !== undefined) {
      if (!Array.isArray(node.s) || node.s.length !== out.length) bad('order');
      var byId = Object.create(null), used = Object.create(null), ordered = [];
      for (i = 0; i < out.length; i++) byId[String(out[i][f])] = out[i];
      for (i = 0; i < node.s.length; i++) { s = String(node.s[i]); if (!(s in byId) || used[s]) bad('order id'); used[s] = 1; ordered.push(byId[s]); }
      out = ordered;
    }
    return out;
  }
  function apply(base, patch){
    if (!isObj(base) || !isObj(patch)) bad('top level');
    var out = applyNode(base, patch);
    if (!isObj(out)) bad('result');
    return out;
  }

  return { diff: diff, apply: apply, hash: hash };
});
