/* MASMS: wording by curriculum. CBC shows "Grade/Grades", 8-4-4 shows "Form/Forms" wherever the app says "Class/Classes".
   Only what is displayed changes: stored data, field values and code names stay as they are. */
(function(root, factory){
  var api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else api.init();
})(typeof window !== 'undefined' ? window : this, function(win){
  // text people typed themselves (messages, quizzes, chat) is left as written
  var SKIP = 'script,style,textarea,[contenteditable="true"],.msg-table,.se-mail,.ai-msg,[class*="quiz-"],[class*="question"],[data-noterms]';
  var WORD = /(^|[^A-Za-z_\-])(class)(es\b|\(es\))?(?![A-Za-z_\-(])/gi;
  function is844(){ try { return curriculumSystem === '844'; } catch(e){ return false; } }
  function like(model, word){
    if (model === model.toUpperCase()) return word.toUpperCase();
    return model.charAt(0) === 'C' ? word : word.toLowerCase();
  }
  function convert(text, old){
    var one = old ? 'Form' : 'Grade', s = String(text);
    if (!/class/i.test(s)) return s;
    // "Class / Grade" would otherwise read "Grade / Grade"
    s = s.replace(/\b(class(?:es)?\s*\/\s*grades?|grades?\s*\/\s*class(?:es)?)\b/gi, function(m){ return /classes|grades/i.test(m) ? 'Classes' : 'Class'; });
    if (!old) s = s.replace(/\bclass grade summary\b/gi, 'Class Performance Summary');
    return s.replace(WORD, function(m, before, word, plural){
      var end = !plural ? '' : plural.toLowerCase() === 'es' ? 's' : '(s)';
      return before + like(word, one) + (word === word.toUpperCase() ? end.toUpperCase() : end);
    });
  }
  // CBC: "Grade" is the learner's level, so the score grade is called "Performance Level"
  var SCORED = /\b(mean|marks?|points|score|low|high|dev)\b|%/i;
  function scoreHeading(node, text){
    var p = node.parentElement, row = p && p.closest('tr');
    if (!row || !/^\s*grade\s*$/i.test(text) || !p.closest('th,thead')) return false;
    return Array.prototype.some.call(row.cells, function(c){ return SCORED.test(c.textContent); });
  }
  function scoreWords(text){
    return String(text).replace(/\bmean grade\b/gi, function(m){ return m === m.toUpperCase() ? 'MEAN PERFORMANCE LEVEL' : 'Mean Performance Level'; });
  }
  // Excel: only the heading rows are reworded, so names and remarks further down stay as entered
  var HEAD_ROWS = 8;
  function sheetWords(rows, old){
    return rows.map(function(r, i){
      if (i >= HEAD_ROWS || !Array.isArray(r)) return r;
      var scored = r.some(function(c){ return typeof c === 'string' && SCORED.test(c); });
      return r.map(function(c){
        if (typeof c !== 'string') return c;
        return !old && scored && /^\s*grade\s*$/i.test(c) ? (c === c.toUpperCase() ? 'PERFORMANCE LEVEL' : 'Performance Level') : convert(c, old);
      });
    });
  }
  function wrapExcel(){
    var X = win.XLSX, u = X && X.utils;
    if (!u || X.__words) return;
    X.__words = true;
    var write = X.writeFile;
    X.writeFile = function(book){
      var old = is844();
      (book.SheetNames || []).forEach(function(name){
        var sheet = book.Sheets[name], range = sheet && sheet['!ref'] && u.decode_range(sheet['!ref']);
        if (!range) return;
        for (var r = range.s.r; r <= Math.min(range.e.r, range.s.r + HEAD_ROWS - 1); r++) {
          var cells = [];
          for (var c = range.s.c; c <= range.e.c; c++) cells.push(sheet[u.encode_cell({ r: r, c: c })]);
          var words = sheetWords([cells.map(function(x){ return x && x.t === 's' ? x.v : null; })], old)[0];
          cells.forEach(function(x, i){ if (x && x.t === 's' && words[i] !== x.v) { x.v = words[i]; delete x.w; delete x.h; delete x.r; } });
        }
      });
      return write.apply(this, arguments);
    };
  }
  var seen = new WeakMap(), ATTRS = ['placeholder', 'title', 'aria-label', 'label'];
  function swap(node, key, value, set, old){
    var all = seen.get(node) || {}, rec = all[key];
    if (!rec || rec.out !== value) rec = { src: value };
    rec.out = convert(rec.src, old);
    if (!old && key === 'text') rec.out = scoreHeading(node, rec.src) ? (rec.src.trim() === 'GRADE' ? 'PERFORMANCE LEVEL' : 'Performance Level') : scoreWords(rec.out);
    if (rec.out === rec.src && !all[key]) return;
    all[key] = rec; seen.set(node, all);
    if (rec.out !== value) set(rec.out);
  }
  function apply(rootNode, old){
    var doc = rootNode.ownerDocument || rootNode;
    var walk = doc.createTreeWalker(rootNode, 4), n;
    while ((n = walk.nextNode())) {
      var p = n.parentElement;
      if (!p || p.closest(SKIP)) continue;
      // an <option> with no value attribute uses its text as its value: pin the value before changing the words
      if (p.tagName === 'OPTION' && !p.hasAttribute('value') && /class/i.test(n.nodeValue)) p.setAttribute('value', p.value);
      (function(t){ swap(t, 'text', t.nodeValue, function(v){ t.nodeValue = v; }, old); })(n);
    }
    var els = rootNode.querySelectorAll ? rootNode.querySelectorAll('[placeholder],[title],[aria-label],optgroup[label]') : [];
    Array.prototype.forEach.call(els, function(el){
      ATTRS.forEach(function(a){
        if (el.hasAttribute(a)) swap(el, a, el.getAttribute(a), function(v){ el.setAttribute(a, v); }, old);
      });
    });
  }
  // PDFs: the words are swapped as they are drawn
  function wrapPdf(){
    var lib = win.jspdf, Real = lib && lib.jsPDF;
    if (!Real || Real.__words) return;
    function Words(){
      var doc = new (Function.prototype.bind.apply(Real, [null].concat([].slice.call(arguments))))();
      var text = doc.text;
      doc.text = function(a){
        var args = [].slice.call(arguments), old = is844();
        var fix = function(v){ return typeof v === 'string' ? convert(v, old) : Array.isArray(v) ? v.map(fix) : v; };
        var i = typeof a === 'number' ? 2 : 0;
        if (!old) { var one = fix; fix = function(v){ return typeof v === 'string' ? scoreWords(one(v)) : Array.isArray(v) ? v.map(fix) : v; }; }   // both text(str, x, y) and the older text(x, y, str)
        args[i] = fix(args[i]);
        return text.apply(this, args);
      };
      return doc;
    }
    Object.keys(Real).forEach(function(k){ Words[k] = Real[k]; });
    Words.API = Real.API; Words.__words = true;
    try { win.jspdf = Object.assign({}, lib, { jsPDF: Words }); if (win.jsPDF === Real) win.jsPDF = Words; } catch(e){}
  }
  function init(){
    var doc = win.document, queued = false, changed = new Set(), mode = null;
    // only the parts that changed are reworded; the whole page only the first time and when the curriculum is switched
    function run(){
      queued = false; wrapPdf(); wrapExcel();
      var old = is844(), parts = Array.from(changed); changed.clear();
      if (old !== mode) { mode = old; apply(doc.body, old); return; }
      parts.forEach(function(el){
        if (!el.isConnected || parts.some(function(o){ return o !== el && o.contains(el); })) return;
        apply(el, old);
      });
    }
    function soon(){ if (!queued) { queued = true; Promise.resolve().then(run); } }
    ['alert', 'confirm', 'prompt'].forEach(function(k){
      var real = win[k];
      win[k] = function(m){ var a = [].slice.call(arguments); if (typeof m === 'string') a[0] = convert(m, is844()); return real.apply(win, a); };
    });
    // print windows are written as one piece of HTML: convert them once they are written
    var open = win.open;
    win.open = function(){
      var w = open.apply(win, arguments);
      try {
        var close = w.document.close;
        w.document.close = function(){ apply(w.document.body, is844()); return close.apply(w.document, arguments); };
      } catch(e){}
      return w;
    };
    function start(){
      new win.MutationObserver(function(list){
        list.forEach(function(m){
          var el = m.target.nodeType === 1 ? m.target : m.target.parentElement;
          if (el) changed.add(el.closest('table,select') || (el === doc.body ? el : el.parentElement || el));
        });
        soon();
      }).observe(doc.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS });
      run();
      win.addEventListener('click', wrapExcel, true);
    }
    if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', start); else start();
  }
  return { sheetWords: sheetWords, convert: convert, apply: apply, init: init };
});
