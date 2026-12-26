/* MASMS: learner/staff names and admission numbers stay on one line in every PDF list, printout and table.
   If a column cannot be made wide enough, the text is made smaller instead of wrapping. */
(function(root, factory){
  var api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else api.init();
})(typeof window !== 'undefined' ? window : this, function(win){
  var KEY = /\bnames?\b|\badm(ission)?\b|^\s*(learner|student|pupil|teacher|parent|guardian)s?\s*$|\b(upi|assessment|index)\s*(no\b|number)/i;
  function isKey(t){ t = String(t == null ? '' : t).trim(); return t.length < 40 && KEY.test(t); }
  function textOf(c){ return c && typeof c === 'object' ? (c.content != null ? c.content : c.title != null ? c.title : c.textContent) : c; }

  // ---- PDF tables ----
  function sides(p){
    if (typeof p === 'number') return 2 * p;
    if (Array.isArray(p)) return (p[1] != null ? p[1] : p[0]) + (p[3] != null ? p[3] : p[1] != null ? p[1] : p[0]);
    p = p || {};
    var x = p.horizontal != null ? p.horizontal : 0;
    return (p.left != null ? p.left : x) + (p.right != null ? p.right : x);
  }
  function widthAt(doc, cell, text, size){
    var font = doc.getFont(), was = doc.getFontSize();
    doc.setFont(cell.styles.font || font.fontName, cell.styles.fontStyle || 'normal'); doc.setFontSize(size);
    var w = doc.getTextWidth(text);
    doc.setFont(font.fontName, font.fontStyle); doc.setFontSize(was);
    return w;
  }
  // a name/adm column, or the value beside a "Name:" / "Adm No:" label
  function target(data){
    var cell = data.cell, i = data.column.index;
    if (cell.colSpan > 1 || data.section !== 'body') return false;
    var head = data.table.head[data.table.head.length - 1];
    if (head && head.cells[i] && isKey(head.cells[i].text.join(' '))) return true;
    var left = data.row.cells[i - 1];
    return !!(left && /:\s*$/.test(left.text.join(' ')) && isKey(left.text.join(' ').replace(/:\s*$/, '')));
  }
  // fitWidth: size the whole table so that each column is as wide as its longest entry and the total is the page width
  function fit(doc, opts){
    var o = Object.assign({}, opts), parse = o.didParseCell;
    var m = o.margin || {}, left = m.left != null ? m.left : 40, right = m.right != null ? m.right : 40;
    var avail = doc.internal.pageSize.getWidth() - left - right;
    var st = o.styles || {}, hs = o.headStyles || {}, base = st.fontSize || 10;
    var pad = sides(st.cellPadding != null ? st.cellPadding : 4) / 2;
    var font = doc.getFont(), was = doc.getFontSize(), name = st.font || 'helvetica';
    var natural = [];
    [[o.head || [], 'bold'], [o.body || [], st.fontStyle || 'normal']].forEach(function(part){
      doc.setFont(name, part[1]); doc.setFontSize(base);
      part[0].forEach(function(row){
        row.forEach(function(c, i){
          var t = textOf(c), w = doc.getTextWidth(String(t == null ? '' : t).replace(/\s+/g, ' ').trim()) + 2 * pad;
          natural[i] = Math.max(natural[i] || 0, w);
        });
      });
    });
    doc.setFont(font.fontName, font.fontStyle); doc.setFontSize(was);
    var total = natural.reduce(function(a, b){ return a + b; }, 0);
    if (!total) return o;
    var scale = Math.min((o.fitWidth.maxScale || 1), avail / total);
    var spare = avail / (total * scale);          // any room left is shared between the columns
    var columns = {};
    natural.forEach(function(w, i){ columns[i] = { cellWidth: w * scale * spare * 0.999 }; });
    o.columnStyles = columns;
    delete o.fitWidth;
    o.didParseCell = function(data){
      if (parse) parse.apply(this, arguments);
      var cell = data.cell, p = cell.styles.cellPadding;
      cell.styles.fontSize = base * scale * 0.97;
      cell.styles.cellPadding = { top: p && p.top != null ? p.top : pad, bottom: p && p.bottom != null ? p.bottom : pad, left: pad * scale, right: pad * scale };
      cell.styles.minCellWidth = 0;
      cell.styles.overflow = 'visible';
      cell.text = [cell.text.join(' ')];
    };
    return o;
  }
  function options(doc, opts){
    if (opts.fitWidth) return fit(doc, opts);
    var o = Object.assign({}, opts), parse = o.didParseCell, draw = o.willDrawCell;
    o.didParseCell = function(data){
      if (parse) parse.apply(this, arguments);
      if (!target(data)) return;
      var cell = data.cell, text = cell.text.join(' ').trim();
      if (!text) return;
      cell.text = [text];
      var size = cell.styles.fontSize, pad = sides(cell.styles.cellPadding), w = widthAt(doc, cell, text, size), fixed = cell.styles.cellWidth;
      if (typeof fixed === 'number') { if (w + pad > fixed) cell.styles.fontSize = Math.max(4, size * (fixed - pad) / w * 0.98); }
      else cell.styles.minCellWidth = Math.max(cell.styles.minCellWidth || 0, w + pad + 1);
    };
    o.willDrawCell = function(data){
      var result = draw && draw.apply(this, arguments);
      if (target(data)) {
        var cell = data.cell, text = cell.text.join(' ').trim(), size = cell.styles.fontSize;
        var room = cell.width - sides(cell.styles.cellPadding), w = text ? widthAt(doc, cell, text, size) : 0;
        cell.text = [text];
        if (w > room && room > 0) doc.setFontSize(Math.max(3, size * room / w * 0.98));
      }
      return result;
    };
    return o;
  }
  function wrapPdf(){
    var API = win.jspdf && win.jspdf.jsPDF && win.jspdf.jsPDF.API, real = API && API.autoTable;
    if (!real || real.__oneLine) return;
    API.autoTable = function(opts){
      return opts && typeof opts === 'object' ? real.call(this, options(this, opts)) : real.apply(this, arguments);
    };
    API.autoTable.__oneLine = true;
  }

  // ---- tables on screen and on paper ----
  function applyTable(table){
    var rows = Array.prototype.slice.call(table.rows), keys = null;
    rows.forEach(function(row){
      var cells = Array.prototype.slice.call(row.cells), col = 0;
      var heading = cells.length > 1 && cells.every(function(c){ return c.tagName === 'TH' || row.parentNode.tagName === 'THEAD'; });
      if (heading) {
        var found = {}, i = 0;
        cells.forEach(function(c){ if (c.colSpan === 1 && isKey(c.textContent)) found[i] = true; i += c.colSpan; });
        if (Object.keys(found).length) keys = found;
      }
      cells.forEach(function(c, n){
        var label = n > 0 && /:\s*$/.test(cells[n - 1].textContent) && isKey(cells[n - 1].textContent.replace(/:\s*$/, ''));
        if (label || (keys && keys[col] && c.colSpan === 1)) c.style.whiteSpace = 'nowrap';
        col += c.colSpan;
      });
    });
  }
  function apply(doc){ Array.prototype.forEach.call(doc.querySelectorAll('table'), applyTable); }

  function init(){
    var d = win.document, queued = false, changed = new Set();
    // only tables that changed are rechecked; everything is rechecked just before printing
    function run(){
      queued = false; wrapPdf();
      changed.forEach(function(t){ if (t.isConnected) applyTable(t); });
      changed.clear();
    }
    function note(list){
      list.forEach(function(m){
        var el = m.target.nodeType === 1 ? m.target : m.target.parentElement;
        var inside = el && el.closest('table');
        if (inside) changed.add(inside);
        Array.prototype.forEach.call(m.addedNodes, function(n){
          if (n.nodeType !== 1) return;
          if (n.tagName === 'TABLE') changed.add(n);
          Array.prototype.forEach.call(n.querySelectorAll('table'), function(t){ changed.add(t); });
        });
      });
      if (changed.size) soon();
    }
    function soon(){ if (!queued) { queued = true; Promise.resolve().then(run); } }
    var open = win.open;
    win.open = function(){
      var w = open.apply(win, arguments);
      try { var close = w.document.close; w.document.close = function(){ apply(w.document); return close.apply(w.document, arguments); }; } catch (e) {}
      return w;
    };
    function start(){
      new win.MutationObserver(note).observe(d.body, { childList: true, subtree: true });
      win.addEventListener('click', wrapPdf, true);      // the PDF library loads after the page
      win.addEventListener('beforeprint', function(){ apply(d); });
      wrapPdf(); apply(d);
    }
    if (d.readyState === 'loading') d.addEventListener('DOMContentLoaded', start); else start();
  }
  return { fit: fit, isKey: isKey, apply: apply, options: options, init: init };
});
