// The tools used on the page while recording: the pen, the click rings and the
// blur picker. overlay.js builds the elements inside its shadow root and hands
// them in; this file holds the behaviour. It is injected just before overlay.js
// and runs in the extension's own world, out of the page's reach.

(() => {
  if (globalThis.__tapecastTools) return;

  const PEN_WIDTH = 5;
  const HOLD_MS = 2500; // a finished stroke stays this long,
  const FADE_MS = 900; // then takes this long to fade away

  const BLUR_ATTR = 'data-tapecast-blur';
  const MAX_CHECKED = 4000; // elements measured when checking that a blur moves nothing
  const RESTORES_PER_FRAME = 3; // a mark the page removed is put back at once this often, then on the next frame
  const RESTORE_TIMER_MS = 200; // stands in for the next frame on a page that is not being drawn
  // Things whose content is a picture; text in them can be of any size.
  const PICTURES = 'img, picture, svg, canvas, video, iframe, object, embed';

  const MOUSE_EVENTS = [
    'pointerdown', 'pointermove', 'pointerup', 'mousedown', 'mousemove', 'mouseup', 'click', 'dblclick', 'auxclick',
  ];

  /** Keeps what the mouse does on a tool's surface from reaching the page's own listeners. */
  function shield(surface) {
    for (const type of MOUSE_EVENTS) surface.addEventListener(type, (event) => event.stopPropagation());
    // A press would otherwise take the keyboard focus away from where the page had it.
    surface.addEventListener('mousedown', (event) => event.preventDefault());
  }

  // ---------------------------------------------------------------- pen ---

  /** Freehand strokes on a canvas that covers the viewport. Points are kept in CSS pixels. */
  function createPen(canvas, onChange) {
    const context = canvas.getContext('2d');
    let strokes = [];
    let current = null;
    let color = '#ff3b30';
    let keep = false;
    let frame = 0;

    function alphaOf(stroke, now) {
      if (keep || stroke.endedAt == null) return 1;
      return Math.min(1, Math.max(0, 1 - (now - stroke.endedAt - HOLD_MS) / FADE_MS));
    }

    function trace(points) {
      context.beginPath();
      context.moveTo(points[0].x, points[0].y);
      // Curving through the midpoints between samples keeps fast strokes smooth.
      for (let i = 1; i < points.length - 1; i += 1) {
        const next = points[i + 1];
        context.quadraticCurveTo(points[i].x, points[i].y, (points[i].x + next.x) / 2, (points[i].y + next.y) / 2);
      }
      const last = points[points.length - 1];
      context.lineTo(last.x, last.y);
      context.stroke();
    }

    function schedule() {
      if (!frame) frame = requestAnimationFrame(paint);
    }

    /** Matches the canvas to the window and the screen's pixel density, and returns that density. */
    function fit() {
      const ratio = window.devicePixelRatio || 1;
      const width = Math.round(canvas.clientWidth * ratio);
      const height = Math.round(canvas.clientHeight * ratio);
      // Checked on every paint: moving to another screen changes the density without a resize event.
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      return ratio;
    }

    function paint() {
      cancelAnimationFrame(frame);
      frame = 0;
      const now = Date.now();
      const before = strokes.length;
      strokes = strokes.filter((stroke) => alphaOf(stroke, now) > 0);
      const ratio = fit();
      context.setTransform(1, 0, 0, 1, 0, 0);
      context.clearRect(0, 0, canvas.width, canvas.height);
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.lineWidth = PEN_WIDTH;
      context.lineCap = 'round';
      context.lineJoin = 'round';
      for (const stroke of strokes) {
        context.globalAlpha = alphaOf(stroke, now);
        context.strokeStyle = stroke.color;
        trace(stroke.points);
      }
      if (strokes.length !== before) onChange();
      if (current || (!keep && strokes.length)) schedule();
    }

    function finishStroke() {
      if (!current) return;
      current.endedAt = Date.now();
      current = null;
      schedule();
    }

    canvas.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || current) return;
      canvas.setPointerCapture(event.pointerId);
      current = { color, pointerId: event.pointerId, endedAt: null, points: [{ x: event.clientX, y: event.clientY }] };
      strokes.push(current);
      onChange();
      schedule();
    });
    canvas.addEventListener('pointermove', (event) => {
      if (!current || event.pointerId !== current.pointerId) return;
      // The browser merges fast movements into one event; the samples in between keep the line true.
      const samples = event.getCoalescedEvents?.() || [];
      for (const sample of samples.length ? samples : [event]) {
        current.points.push({ x: sample.clientX, y: sample.clientY });
      }
      schedule();
    });
    const onPointerEnd = (event) => {
      if (current && event.pointerId === current.pointerId) finishStroke();
    };
    canvas.addEventListener('pointerup', onPointerEnd);
    canvas.addEventListener('pointercancel', onPointerEnd);
    shield(canvas);

    return {
      repaint: paint,
      /** While active the canvas takes the mouse; otherwise the page gets it. */
      setActive(on) {
        canvas.classList.toggle('drawing', on);
        if (!on) finishStroke();
      },
      setColor(value) {
        color = value;
      },
      setKeep(on) {
        if (keep === on) return;
        keep = on;
        // Strokes that were being kept start their fade from now, not from when they were drawn.
        const now = Date.now();
        if (!on) for (const stroke of strokes) if (stroke.endedAt != null) stroke.endedAt = now;
        schedule();
      },
      clear() {
        strokes = [];
        current = null;
        paint();
        onChange();
      },
      get count() {
        return strokes.length;
      },
      destroy() {
        cancelAnimationFrame(frame);
      },
    };
  }

  // -------------------------------------------------------- click rings ---

  /** A ring that pulses wherever the page is pressed. */
  function createClickRings(container, host) {
    let enabled = false;

    function onPress(event) {
      // Presses on our own controls and on the drawing surface are not clicks on the page.
      if (!enabled || event.target === host) return;
      const ring = document.createElement('div');
      ring.className = 'ring';
      ring.style.left = `${event.clientX}px`;
      ring.style.top = `${event.clientY}px`;
      ring.addEventListener('animationend', () => ring.remove());
      container.append(ring);
    }
    window.addEventListener('pointerdown', onPress, true);

    return {
      setEnabled(on) {
        enabled = on;
      },
      destroy() {
        window.removeEventListener('pointerdown', onPress, true);
        container.replaceChildren();
      },
    };
  }

  // --------------------------------------------------------------- blur ---

  /**
   * Click-to-blur. A blurred element only carries a marker attribute; the blur
   * itself comes from style rules the service worker adds with the browser's
   * highest priority, so the page's own styles cannot switch it off. The
   * marker's value picks the rule: how strong the blur is, and "box" when it
   * is kept inside the element's box.
   *
   * A page that rewrites the element can take the marker off. It is put back
   * every time, for as long as the element is blurred. If the page takes it
   * off again before the picture is even drawn, a plain cover is laid over the
   * element instead, in our own layer, where the page cannot reach it.
   */
  function createBlur({ host, catcher, outline, label, covers, onChange }) {
    const blurred = new Map(); // element -> { mark, restores, cover }
    let levels = [10]; // blur strengths the style rules offer, in px, weakest first
    let picking = false;
    let frame = 0; // the next frame, in which removed marks are put back and covers follow their elements
    let frameTimer = 0;
    let justRestored = false; // true from that frame's restore until the frame has been drawn

    function schedule() {
      if (frame) return;
      frame = requestAnimationFrame(onFrame);
      frameTimer = setTimeout(onFrame, RESTORE_TIMER_MS);
    }

    function place(element, cover) {
      const rect = element.getBoundingClientRect();
      cover.hidden = !element.isConnected || rect.width === 0 || rect.height === 0;
      cover.style.left = `${rect.left}px`;
      cover.style.top = `${rect.top}px`;
      cover.style.width = `${rect.width}px`;
      cover.style.height = `${rect.height}px`;
    }

    function onFrame() {
      cancelAnimationFrame(frame);
      clearTimeout(frameTimer);
      frame = 0;
      let covered = false;
      for (const [element, state] of blurred) {
        state.restores = 0;
        if (state.cover) {
          covered = true;
          place(element, state.cover);
        } else if (element.getAttribute(BLUR_ATTR) !== state.mark) {
          element.setAttribute(BLUR_ATTR, state.mark);
        }
      }
      justRestored = true;
      setTimeout(() => {
        justRestored = false;
      });
      // Covers have to follow their elements as the page scrolls and changes.
      if (covered) schedule();
    }

    function cover(element, state) {
      state.cover = document.createElement('div');
      state.cover.className = 'cover';
      covers.append(state.cover);
      place(element, state.cover);
      onChange('covered');
    }

    // Pages that rewrite an element's attributes must not undo a blur. Putting
    // the marker back at once, without limit, would never end against a page
    // that watches for it the same way, so each frame allows only a few.
    const guard = new MutationObserver((records) => {
      for (const { target } of records) {
        const state = blurred.get(target);
        if (!state || state.cover || target.getAttribute(BLUR_ATTR) === state.mark) continue;
        if (state.restores < RESTORES_PER_FRAME) {
          state.restores += 1;
          target.setAttribute(BLUR_ATTR, state.mark);
        } else if (justRestored) {
          cover(target, state); // this frame would be drawn without the blur
        }
        schedule();
      }
    });

    /** The size of the largest thing to hide: the tallest type, or the short side of a picture. */
    function largestDetail(element) {
      const inside = element.querySelectorAll('*');
      let size = 0;
      for (let i = -1; i < inside.length && i < MAX_CHECKED; i += 1) {
        const node = i < 0 ? element : inside[i];
        const style = getComputedStyle(node);
        size = Math.max(size, parseFloat(style.fontSize) || 0);
        if (node.matches(PICTURES) || node.localName.includes('-') || style.backgroundImage.includes('url(')) {
          const rect = node.getBoundingClientRect();
          size = Math.max(size, Math.min(rect.width, rect.height));
        }
      }
      return size;
    }

    /** The marker value for an element: a blur half as wide as its largest detail leaves nothing readable. */
    function markFor(element) {
      const needed = largestDetail(element) / 2;
      const level = levels.find((px) => px >= needed) || levels[levels.length - 1];
      // The blur of a box stays inside it. Text that runs within a line has no box of its own to keep it in.
      const boxed = element.matches(PICTURES) || getComputedStyle(element).display !== 'inline';
      return boxed ? `${level} box` : String(level);
    }

    /** The element a click at this point would act on: a blurred ancestor first, else the thing itself. */
    function targetAt(x, y) {
      const under = document.elementsFromPoint(x, y).find((node) => node !== host);
      for (let node = under; node; node = node.parentElement) if (blurred.has(node)) return node;
      // Blurring the whole page would also blur our controls' backdrop and unpin fixed headers.
      return !under || under === document.documentElement || under === document.body ? null : under;
    }

    function showOutline(target) {
      outline.hidden = !target;
      if (!target) return;
      const rect = target.getBoundingClientRect();
      outline.style.left = `${rect.left}px`;
      outline.style.top = `${rect.top}px`;
      outline.style.width = `${rect.width}px`;
      outline.style.height = `${rect.height}px`;
      outline.classList.toggle('low', rect.top < 24);
      label.textContent = blurred.has(target) ? 'Click to unblur' : 'Click to blur';
    }

    function boxes(element) {
      const inside = element.querySelectorAll('*');
      const list = [element.getBoundingClientRect()];
      for (let i = 0; i < inside.length && i < MAX_CHECKED; i += 1) list.push(inside[i].getBoundingClientRect());
      return list;
    }

    function moved(before, after) {
      return before.some((box, i) =>
        ['left', 'top', 'width', 'height'].some((side) => Math.abs(box[side] - after[i][side]) > 0.5));
    }

    function blur(element) {
      const before = boxes(element);
      const mark = markFor(element);
      element.setAttribute(BLUR_ATTR, mark);
      // A blur re-anchors absolutely placed children. If anything inside moved, leave the element alone.
      if (moved(before, boxes(element))) {
        element.removeAttribute(BLUR_ATTR);
        return false;
      }
      blurred.set(element, { mark, restores: 0, cover: null });
      guard.observe(element, { attributes: true, attributeFilter: [BLUR_ATTR] });
      return true;
    }

    function unblur(element) {
      // Forgotten first, so the guard does not put the marker back.
      blurred.get(element).cover?.remove();
      blurred.delete(element);
      element.removeAttribute(BLUR_ATTR);
    }

    const onMove = (event) => showOutline(targetAt(event.clientX, event.clientY));
    const onScroll = () => showOutline(null); // the outline would be left behind; the next move redraws it
    shield(catcher);
    catcher.addEventListener('pointermove', onMove);
    catcher.addEventListener('pointerleave', () => showOutline(null));
    catcher.addEventListener('click', (event) => {
      const target = targetAt(event.clientX, event.clientY);
      if (!target) return;
      let result = 'unblurred';
      if (blurred.has(target)) unblur(target);
      else result = blur(target) ? 'blurred' : 'refused';
      showOutline(target);
      onChange(result);
    });

    function clear() {
      guard.disconnect();
      for (const element of [...blurred.keys()]) unblur(element);
    }

    return {
      clear,
      /** The blur strengths the style rules offer, as the service worker reports them. */
      setLevels(list) {
        levels = list;
      },
      /** While picking, a transparent sheet takes the mouse so clicks choose things instead of using the page. */
      setPicking(on) {
        if (picking === on) return;
        picking = on;
        catcher.hidden = !on;
        if (on) window.addEventListener('scroll', onScroll, true);
        else {
          window.removeEventListener('scroll', onScroll, true);
          showOutline(null);
        }
      },
      /** What is hidden on the page right now. An element the page has thrown away is not. */
      get count() {
        return [...blurred.keys()].filter((element) => element.isConnected).length;
      },
      /** How many of them are hidden by a cover because the page kept undoing the blur. */
      get covered() {
        return [...blurred.values()].filter((state) => state.cover).length;
      },
      destroy() {
        this.setPicking(false);
        cancelAnimationFrame(frame);
        clearTimeout(frameTimer);
        clear();
      },
    };
  }

  globalThis.__tapecastTools = { createPen, createClickRings, createBlur };
})();
