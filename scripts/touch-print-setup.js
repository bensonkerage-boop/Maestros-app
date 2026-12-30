// Phones have no right-click: press and hold a timetable part to open its Print setup.
(function () {
  var timer = 0, firedAt = 0;
  var css = document.createElement('style');
  css.textContent = '@media (pointer:coarse){[oncontextmenu*="Setup"]{-webkit-touch-callout:none;-webkit-user-select:none;user-select:none}}' +
    '@media (max-width:700px),(max-height:500px){.preview-modal.tt-printsetup-scaled{transform:none;width:96vw;max-height:88vh;max-height:88dvh;overflow:auto}}';
  document.head.appendChild(css);
  function stop() { clearTimeout(timer); timer = 0; }
  document.addEventListener('touchstart', function (e) {
    stop();
    var el = e.target.closest && e.target.closest('[oncontextmenu*="Setup"]');
    if (!el || e.touches.length !== 1) return;
    var x = e.touches[0].clientX, y = e.touches[0].clientY, t = e.target, fired = false;
    function move(ev) {
      var p = ev.touches[0];
      if (ev.touches.length !== 1 || Math.abs(p.clientX - x) > 10 || Math.abs(p.clientY - y) > 10) stop();
    }
    // listen on the touched node itself: opening the dialog re-renders and detaches it
    function end(ev) {
      stop();
      if (fired && ev.cancelable) ev.preventDefault();   // no tap after a long press
      t.removeEventListener('touchmove', move); t.removeEventListener('touchend', end); t.removeEventListener('touchcancel', end);
    }
    t.addEventListener('touchmove', move, { passive: true });
    t.addEventListener('touchend', end); t.addEventListener('touchcancel', end);
    timer = setTimeout(function () {
      fired = true; firedAt = Date.now();
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
    }, 500);
  }, { capture: true, passive: true });
  // Android also raises its own contextmenu on long press: never open twice
  document.addEventListener('contextmenu', function (e) {
    if (!e.isTrusted) return;
    if (Date.now() - firedAt < 1200) { e.preventDefault(); e.stopImmediatePropagation(); }
    else stop();
  }, true);
})();
