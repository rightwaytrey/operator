// Pinch-to-zoom and pan for a noVNC client, served by viewer.py as /zoom.js.
//
// noVNC has no local zoom of its own. On a phone it turns a pinch into
// ctrl+wheel inside the *remote* session and a two-finger drag into remote
// scrolling, which is useless when the whole desktop is 390px wide. Here the
// fingers zoom and pan the picture on the phone instead.
//
// How it works: the RFB draws into `target`, fitting the canvas to it
// (rfb.scaleViewport). Zooming is just making `target` bigger and translating
// it inside `stage` (overflow hidden), then poking rfb.scaleViewport so noVNC
// refits its canvas to the new size. noVNC keeps control of the canvas's CSS
// size, so its own mouse-coordinate math stays right at any zoom.
//
// Two fingers are ours entirely. Once they move past SLOP the gesture is
// decided, once, by which is larger: the change in their spacing (a pinch:
// zoom, and pan with the midpoint) or the travel of their midpoint (a drag:
// scroll the session). It never changes its mind mid-gesture -- fingers
// drift apart during a long scroll, and that drift used to turn the scroll
// into a zoom. Panning a zoomed picture is done with the pinch, since the
// drag is the only way to scroll.
//
// A drag that is still moving when the fingers lift keeps scrolling and
// coasts to a stop, as a phone's own scrolling does; any new touch stops it.
//
// Scrolling is sent as synthetic wheel events on noVNC's canvas, scaled so
// the remote content keeps up with the fingers at any zoom. noVNC's own
// two-finger gestures (a 50px dead zone, then one wheel click per 50px of
// finger; pinch as ctrl+wheel in the session) are dropped: its gesture
// handler reports them as gesturestart/move/end events on the canvas, and we
// stop the 'twodrag' and 'pinch' ones in the capture phase. Its other
// gestures are untouched: one finger taps, drags and long-presses, a
// two-finger tap right-clicks.
//
// Options: `rfb` is a function returning the current RFB (the full client
// makes a new one on every reconnect); `win` is the window `stage` lives in;
// `viewOnly` says the page never sends input, which frees one finger to pan,
// a double-tap to toggle zoom, and ctrl+wheel (trackpad pinch) to zoom.
export function pinchZoom({ stage, target, rfb, win = window, viewOnly = false }) {
  const doc = stage.ownerDocument;
  const SLOP = 10;                       // px of movement before a touch means anything
  const CLICK_PX = 120;                  // remote px one wheel click scrolls (Chrome: measured)
  const WHEEL = 100;                     // deltaY that noVNC always turns into one click
  const TAP_PX = 20, TAP_MS = 500;       // a second tap this close and this soon is a double-tap
  const FLING_MIN = 0.25;                // px/ms a drag must be doing at lift-off to coast
  const FLING_MAX = 5;                   // px/ms cap
  const FLING_TAU = 325;                 // ms: the coast's speed falls by 1/e in this time

  let z = 1, tx = 0, ty = 0;             // zoom and the target's offset inside the stage
  let W = 0, H = 0, ox = 0, oy = 0;      // stage size and position in the viewport
  let fitW = 0, fitH = 0, zmax = 4;      // the fitted (1x) size of the picture
  let pinch = null;                      // two fingers down
  let finger = null;                     // one finger down (viewOnly pages only)
  let lastTap = null;
  let sent = null;                       // the last tap noVNC sent: { type, t, x, y }
  let fling = 0;                         // rAF id while a scroll is coasting
  let raf = 0;

  stage.style.touchAction = 'none';
  stage.style.overflow = 'hidden';

  function measure() {
    const canvas = target.querySelector('canvas');
    const r = stage.getBoundingClientRect();
    W = r.width; H = r.height; ox = r.left; oy = r.top;
    if (!canvas || !canvas.width || !canvas.height || !W || !H) return false;
    const s = Math.min(W / canvas.width, H / canvas.height);
    fitW = canvas.width * s;
    fitH = canvas.height * s;
    zmax = Math.max(4, canvas.width / fitW);   // at least 4x, and at least 1:1
    if (!target.style.width) {
      // Not zoomed yet: noVNC centres the canvas in the full-size target,
      // so that is where our maths must start from.
      z = 1; tx = (W - fitW) / 2; ty = (H - fitH) / 2;
    }
    return true;
  }

  function apply() {
    if (raf) return;
    raf = win.requestAnimationFrame(() => {
      raf = 0;
      z = Math.min(Math.max(z, 1), zmax);
      const w = Math.round(fitW * z), h = Math.round(fitH * z);
      tx = w <= W ? (W - w) / 2 : Math.min(0, Math.max(W - w, tx));
      ty = h <= H ? (H - h) / 2 : Math.min(0, Math.max(H - h, ty));
      target.style.width = w + 'px';
      target.style.height = h + 'px';
      target.style.transform = `translate(${tx}px, ${ty}px)`;
      const r = rfb();
      if (r) r.scaleViewport = true;     // the setter always refits the canvas
    });
  }

  // Zoom to `zNew` keeping the picture under stage point (px, py) in place.
  function zoomAbout(zNew, px, py) {
    zNew = Math.min(Math.max(zNew, 1), zmax);
    tx = px - (px - tx) / z * zNew;
    ty = py - (py - ty) / z * zNew;
    z = zNew;
    apply();
  }

  function reset() {
    stopCoast();
    z = 1; tx = ty = 0; pinch = finger = null;
    target.style.width = target.style.height = target.style.transform = '';
    win.requestAnimationFrame(() => { const r = rfb(); if (r) r.scaleViewport = true; });
  }

  // Scroll the session by (dx, dy) px of finger travel, as whole wheel
  // clicks under the point where the gesture was decided; the remainder
  // carries in `g.acc`. `g` is the gesture: { cx, cy, acc }.
  function scroll(g, dx, dy) {
    const canvas = target.querySelector('canvas');
    if (!canvas) return;
    const perPx = canvas.width / (fitW * z) / CLICK_PX;   // clicks per px of finger
    for (const axis of ['x', 'y']) {
      g.acc[axis] -= (axis === 'x' ? dx : dy) * perPx;    // content follows the fingers
      let n = Math.round(g.acc[axis]);   // nearest click: responds at half a click
      g.acc[axis] -= n;
      for (const d = Math.sign(n) * WHEEL; n; n -= Math.sign(n)) {
        canvas.dispatchEvent(new win.WheelEvent('wheel', {
          bubbles: true, cancelable: true, clientX: g.cx, clientY: g.cy,
          deltaX: axis === 'x' ? d : 0, deltaY: axis === 'y' ? d : 0 }));
      }
    }
  }

  // The speed of a scroll at lift-off, px/ms along its axis, from the moves
  // of its last 150 ms; 0 if the fingers had come to rest before lifting.
  function liftSpeed(g, now) {
    const s = g.track.filter(m => now - m.t <= 150);
    if (s.length < 2 || now - s[s.length - 1].t > 100) return 0;
    const dt = s[s.length - 1].t - s[0].t;
    const v = dt > 0 ? (s[s.length - 1].p - s[0].p) / dt : 0;
    return Math.abs(v) < FLING_MIN ? 0 : Math.max(-FLING_MAX, Math.min(FLING_MAX, v));
  }

  function coast(g, v) {
    let last = win.performance.now();
    const step = (now) => {
      const dt = Math.min(now - last, 50);   // a stalled frame must not jump
      last = now;
      scroll(g, g.axis === 'x' ? v * dt : 0, g.axis === 'y' ? v * dt : 0);
      v *= Math.exp(-dt / FLING_TAU);
      fling = Math.abs(v) > 0.02 ? win.requestAnimationFrame(step) : 0;
    };
    fling = win.requestAnimationFrame(step);
  }

  function stopCoast() {
    if (fling) win.cancelAnimationFrame(fling);
    fling = 0;
  }

  // noVNC's gesture events, seen before it handles them. Its two-finger
  // drag and pinch are dropped (see the top of the file). Its taps get one
  // correction: noVNC sends a tap that lands within 50px and 1s of the last
  // one to the *earlier* spot, so a double-tap hits one place. On a phone
  // 50px is a sixth of the desktop: tapping a button next to the one just
  // tapped clicked the first again. Only a real double-tap (TAP_PX, TAP_MS)
  // keeps that; otherwise noVNC is made to forget the earlier tap.
  function onGesture(e) {
    const type = e.detail && e.detail.type;
    if (type === 'twodrag' || type === 'pinch') {
      e.stopImmediatePropagation();
    } else if (e.type === 'gesturestart' && /tap$/.test(type || '')) {
      const now = e.timeStamp, p = e.detail;
      const again = sent && sent.type === type && now - sent.t < TAP_MS &&
        Math.hypot(p.clientX - sent.x, p.clientY - sent.y) < TAP_PX;
      const r = rfb();
      if (!again && r) r._gestureLastTapTime = null;   // private, but all there is
      // A repeat is measured from the first tap, as noVNC measures it.
      sent = again ? { ...sent, t: now } : { type, t: now, x: p.clientX, y: p.clientY };
    }
  }

  function point(t) { return { x: t.clientX - ox, y: t.clientY - oy }; }

  function pair(e) {
    const a = point(e.touches[0]), b = point(e.touches[1]);
    return { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  }

  function onTarget(e) {
    for (const t of e.touches) if (!target.contains(t.target)) return false;
    return true;
  }

  function onStart(e) {
    stopCoast();
    if (!onTarget(e)) return;
    if (e.touches.length === 2) {
      if (!measure()) return;
      finger = null;
      pinch = { ...pair(e), z0: z, tx0: tx, ty0: ty, mode: null };
      e.preventDefault();
    } else if (e.touches.length === 1 && viewOnly) {
      if (!measure()) return;
      const p = point(e.touches[0]);
      finger = { x: p.x, y: p.y, tx0: tx, ty0: ty, moved: false };
      e.preventDefault();
    }
  }

  function onMove(e) {
    if (pinch && e.touches.length >= 2) {
      const g = pair(e);
      if (!pinch.mode) {
        const spread = Math.abs(g.d - pinch.d);
        const travel = Math.hypot(g.x - pinch.x, g.y - pinch.y);
        if (spread < SLOP && travel < SLOP) { e.preventDefault(); return; }
        // A page that sends no input has nothing to scroll: its drag pans.
        const mode = viewOnly || spread > travel ? 'zoom' : 'scroll';
        // One axis per scroll, so a vertical drag does not also nudge sideways.
        const axis = Math.abs(g.x - pinch.x) > Math.abs(g.y - pinch.y) ? 'x' : 'y';
        pinch = { ...g, z0: z, tx0: tx, ty0: ty, mode, axis,   // no jump: start from here
                  cx: g.x + ox, cy: g.y + oy, lx: pinch.x, ly: pinch.y, acc: { x: 0, y: 0 }, track: [] };
      }
      if (pinch.mode === 'scroll') {
        scroll(pinch, pinch.axis === 'x' ? g.x - pinch.lx : 0, pinch.axis === 'y' ? g.y - pinch.ly : 0);
        pinch.track.push({ t: e.timeStamp, p: pinch.axis === 'x' ? g.x : g.y });
        if (pinch.track.length > 20) pinch.track.shift();
        pinch.lx = g.x; pinch.ly = g.y;
        e.preventDefault();
        return;
      }
      z = Math.min(Math.max(pinch.z0 * g.d / pinch.d, 1), zmax);
      tx = g.x - (pinch.x - pinch.tx0) / pinch.z0 * z;
      ty = g.y - (pinch.y - pinch.ty0) / pinch.z0 * z;
      apply();
      e.preventDefault();
    } else if (finger && e.touches.length === 1) {
      const p = point(e.touches[0]);
      if (Math.hypot(p.x - finger.x, p.y - finger.y) >= SLOP) finger.moved = true;
      if (finger.moved && z > 1) {
        tx = finger.tx0 + p.x - finger.x;
        ty = finger.ty0 + p.y - finger.y;
        apply();
      }
      e.preventDefault();
    }
  }

  function onEnd(e) {
    if (pinch && e.touches.length < 2) {
      if (pinch.mode === 'scroll' && e.type === 'touchend') {
        const v = liftSpeed(pinch, e.timeStamp);
        if (v) coast(pinch, v);
      }
      pinch = null;
      if (viewOnly && e.touches.length === 1) {
        const p = point(e.touches[0]);
        finger = { x: p.x, y: p.y, tx0: tx, ty0: ty, moved: true };
      }
    }
    if (e.touches.length === 0) {
      const tap = finger && !finger.moved && e.changedTouches.length === 1
        ? point(e.changedTouches[0]) : null;
      finger = null;
      if (tap) doubleTap(tap, e.timeStamp);
    }
  }

  function doubleTap(p, now) {
    if (lastTap && now - lastTap.t < 300 && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 30) {
      lastTap = null;
      zoomAbout(z > 1 ? 1 : 2.5, p.x, p.y);
    } else {
      lastTap = { t: now, x: p.x, y: p.y };
    }
  }

  function onWheel(e) {
    if (!target.contains(e.target) || !measure()) return;
    const p = { x: e.clientX - ox, y: e.clientY - oy };
    if (e.ctrlKey) {                      // a trackpad pinch arrives as ctrl+wheel
      zoomAbout(z * Math.exp(-e.deltaY / 200), p.x, p.y);
    } else if (z > 1) {
      tx -= e.deltaX; ty -= e.deltaY;
      apply();
    } else {
      return;
    }
    e.preventDefault();
  }

  const opts = { capture: true, passive: false };
  doc.addEventListener('touchstart', onStart, opts);
  doc.addEventListener('touchmove', onMove, opts);
  doc.addEventListener('touchend', onEnd, opts);
  doc.addEventListener('touchcancel', onEnd, opts);
  for (const t of ['gesturestart', 'gesturemove', 'gestureend']) doc.addEventListener(t, onGesture, true);
  if (viewOnly) doc.addEventListener('wheel', onWheel, opts);
  win.addEventListener('resize', reset);   // rotate, keyboard: back to fit

  return { reset, get zoom() { return z; } };
}
