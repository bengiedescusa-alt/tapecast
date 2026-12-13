// Injected on demand into the page being recorded: camera bubble, countdown,
// the recording controls and the on-page tools (pen, click rings, blur), whose
// behaviour is in tools.js. The camera picture itself, with its background
// blur, is drawn by camera/camera.js inside the bubble's frame. Everything
// lives in a closed shadow root so the page's styles cannot leak in and ours
// cannot leak out. The DOM is built node by node (no innerHTML) so pages that
// enforce Trusted Types are fine.

(() => {
  if (globalThis.__tapecastOverlay) return;
  globalThis.__tapecastOverlay = true;

  const SIZES = { s: 132, m: 196, l: 300 };
  const MARGIN = 20;
  // A take shorter than this is deleted without asking; the floating window does the same.
  const CANCEL_ASKS_AFTER_MS = 3000;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const { createPen, createClickRings, createBlur } = globalThis.__tapecastTools;

  const PEN_COLORS = [
    ['#ff3b30', 'Red'],
    ['#ffd60a', 'Yellow'],
    ['#34c759', 'Green'],
    ['#0a84ff', 'Blue'],
  ];
  // Same key and shape as DEFAULT_TOOLS in lib/common.js, which this script cannot import.
  const DEFAULT_TOOLS = { clickHighlight: false, penColor: PEN_COLORS[0][0], keepStrokes: false };
  // Same key and shape as DEFAULT_CAMERA in lib/common.js.
  const DEFAULT_CAMERA = { background: 'off', shape: 'circle', mirror: true };
  const BUBBLE_SIZES = [['s', 'S', 'Small'], ['m', 'M', 'Medium'], ['l', 'L', 'Large']];
  const BUBBLE_SHAPES = [['circle', 'Circle', 'Round bubble'], ['rounded', 'Rounded', 'Bubble with rounded corners']];
  const BACKGROUNDS = [
    ['off', 'Off', 'No background blur'],
    ['light', 'Light', 'Light background blur'],
    ['strong', 'Strong', 'Strong background blur'],
  ];
  const BLUR_HINT = 'Click things on the page to blur or unblur them. Blur clears if the page reloads.';
  const BLUR_COVERED = 'This page keeps undoing the blur, so what you blurred there is covered instead.';
  const BLUR_REFUSED = 'Blurring that would move things on the page. Blur the items inside it instead.';

  const ICONS = {
    stop: 'M7 7h10v10H7z',
    pause: 'M8 6h3v12H8zM13 6h3v12h-3z',
    play: 'M8 5.5v13l11-6.5z',
    restart: 'M12 5a7 7 0 1 1-6.6 4.7l1.9.7A5 5 0 1 0 12 7v3L7.5 6 12 2z',
    trash: 'M9 3h6l1 2h4v2H4V5h4zM6 9h12l-1 12H7zM10 11v8h1.6v-8zm2.4 0v8H14v-8z',
    pen: 'M4 20l1.2-4.6L15.8 4.8l3.4 3.4L8.6 18.8zM17 3.6l1.3-1.3 3.4 3.4-1.3 1.3z',
    clicks: 'M12 4a8 8 0 1 0 0 16a8 8 0 0 0 0-16zm0 2a6 6 0 1 1 0 12a6 6 0 0 1 0-12zM12 9.5a2.5 2.5 0 1 0 0 5a2.5 2.5 0 0 0 0-5z',
    blur: 'M12 3c3.6 4.1 6 7.3 6 10.6a6 6 0 0 1-12 0C6 10.3 8.4 7.1 12 3z',
    notes: 'M6 3h9l4 4v14H6zM8.5 11v1.6h7V11zM8.5 14.5v1.6h7v-1.6z',
    camera: 'M3 6.5h12.5v3.6L21 7v10l-5.5-3.1v3.6H3z',
  };

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .layer { position: fixed; inset: 0; pointer-events: none; font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; }
    [hidden] { display: none !important; }

    .countdown { position: absolute; inset: 0; display: grid; place-content: center; justify-items: center; gap: 18px; background: rgba(10, 11, 14, 0.5); pointer-events: auto; cursor: pointer; }
    .countdown span { color: #fff; font-size: 168px; font-weight: 700; line-height: 1; font-variant-numeric: tabular-nums; text-shadow: 0 6px 30px rgba(0, 0, 0, 0.5); }
    .countdown small { padding: 6px 12px; border-radius: 999px; background: rgba(17, 19, 24, 0.7); color: #f2f3f5; font: 600 14px/1.2 system-ui, sans-serif; }

    .ink { position: absolute; inset: 0; width: 100%; height: 100%; touch-action: none; }
    .ink.drawing { pointer-events: auto; cursor: crosshair; }

    .ring { position: absolute; width: 48px; height: 48px; margin: -24px 0 0 -24px; border: 4px solid #ff9f0a; border-radius: 50%; background: rgba(255, 159, 10, 0.22); box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.4), inset 0 0 0 1px rgba(0, 0, 0, 0.4); animation: ring 700ms ease-out forwards; }
    @keyframes ring { from { transform: scale(0.35); opacity: 1; } 60% { opacity: 1; } to { transform: scale(1.2); opacity: 0; } }
    @keyframes ring-still { from { opacity: 1; } 60% { opacity: 1; } to { opacity: 0; } }

    .cover { position: absolute; border-radius: 3px; background: #6f7480; }
    .picker { position: absolute; inset: 0; pointer-events: auto; cursor: crosshair; }
    .pick { position: absolute; border: 2px solid #ff6542; border-radius: 3px; background: rgba(255, 101, 66, 0.14); }
    .pick span { position: absolute; left: -2px; bottom: 100%; padding: 3px 7px; border-radius: 4px 4px 0 0; background: #ff6542; color: #1a0d08; font: 600 11px/1.3 system-ui, sans-serif; white-space: nowrap; }
    .pick.low span { top: 0; bottom: auto; left: 0; border-radius: 0 0 4px 0; }

    .bubble { position: absolute; pointer-events: auto; cursor: grab; touch-action: none; user-select: none; }
    .bubble.dragging { cursor: grabbing; }
    .bubble .frame { width: 100%; height: 100%; border-radius: 50%; overflow: hidden; background: #1b1e26; box-shadow: 0 0 0 3px rgba(255, 255, 255, 0.9), 0 10px 30px rgba(0, 0, 0, 0.35); }
    .bubble.rounded .frame { border-radius: 16%; }
    .bubble iframe { width: 100%; height: 100%; border: 0; display: block; pointer-events: none; }
    .sizes { position: absolute; left: 50%; bottom: calc(100% + 8px); transform: translateX(-50%); display: flex; gap: 2px; padding: 3px; border-radius: 999px; background: rgba(17, 19, 24, 0.92); opacity: 0; transition: opacity 120ms; }
    .bubble.high .sizes { bottom: auto; top: calc(100% + 8px); }
    .bubble:hover .sizes, .bubble:focus-within .sizes { opacity: 1; }
    .sizes button { width: 28px; height: 24px; border: 0; border-radius: 999px; background: transparent; color: #c9cdd6; font: 600 11px/1 system-ui, sans-serif; cursor: pointer; }
    .sizes button[aria-pressed='true'] { background: #fff; color: #111318; }

    /* The tray sits beside the bar when there is room and above it when there is not. */
    .dock { position: absolute; left: ${MARGIN}px; bottom: ${MARGIN}px; max-width: calc(100% - ${MARGIN * 2}px); display: flex; flex-wrap: wrap-reverse; align-items: flex-start; gap: 8px; }
    /* The round bubble over other apps starts in the lower left corner of the screen; the toolbar keeps out of its way. */
    .dock.aside { left: auto; right: ${MARGIN}px; justify-content: flex-end; }
    .bar, .tray { pointer-events: auto; background: rgba(17, 19, 24, 0.92); box-shadow: 0 8px 24px rgba(0, 0, 0, 0.3); color: #f2f3f5; }
    .bar { display: flex; flex-wrap: wrap; align-items: center; gap: 2px; padding: 5px; border-radius: 21px; opacity: 0.65; transition: opacity 120ms; }
    .bar:hover, .bar:focus-within, .bar.paused, .bar.busy { opacity: 1; }
    .bar button { display: inline-flex; align-items: center; justify-content: center; gap: 7px; height: 32px; min-width: 32px; padding: 0 7px; border: 0; border-radius: 999px; background: transparent; color: inherit; cursor: pointer; font: 600 13px/1 system-ui, sans-serif; font-variant-numeric: tabular-nums; }
    .bar button:hover { background: rgba(255, 255, 255, 0.12); }
    .bar button:is([aria-pressed='true'], [aria-expanded='true']) { background: #f2f3f5; color: #111318; }
    .dock button:focus-visible, .sizes button:focus-visible { outline: 2px solid #ff6542; outline-offset: 1px; }
    .dock button:disabled { opacity: 0.45; cursor: default; }
    .bar svg { width: 18px; height: 18px; fill: currentColor; flex: none; }
    .bar .stop { padding-right: 12px; }
    .bar .stop svg { fill: #ff6542; }
    .bar .sep { width: 1px; height: 18px; margin: 0 3px; background: rgba(255, 255, 255, 0.18); }

    .tray { max-width: 470px; padding: 5px 6px 5px 12px; border-radius: 21px; font: 500 13px/1.35 system-ui, sans-serif; }
    .tray .group { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; min-height: 32px; }
    .tray p { flex: 1 1 210px; margin: 3px 0; }
    .tray button { height: 28px; padding: 0 11px; border: 1px solid rgba(255, 255, 255, 0.28); border-radius: 999px; background: transparent; color: inherit; cursor: pointer; font: 600 12.5px/1 system-ui, sans-serif; white-space: nowrap; }
    .tray button:hover:not(:disabled) { background: rgba(255, 255, 255, 0.12); }
    .tray .choices { display: flex; align-items: center; gap: 4px; }
    .tray .choices span { margin-right: 2px; color: #c9cdd6; font-size: 12.5px; }
    .tray .choices button[aria-pressed='true'], .tray .choices button[aria-pressed='true']:hover { border-color: #f2f3f5; background: #f2f3f5; color: #111318; }
    .tray button.strong { border-color: #ff6542; background: #ff6542; color: #1a0d08; }
    .tray button.strong:hover { background: #ff7a5c; }
    .tray .colors { display: flex; gap: 6px; }
    .tray button.swatch { width: 22px; height: 22px; padding: 0; border: 2px solid transparent; background: var(--ink); box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.25); }
    .tray button.swatch:hover { background: var(--ink); }
    .tray button.swatch[aria-pressed='true'] { border-color: #fff; box-shadow: 0 0 0 2px #111318 inset; }
    .tray button.switch { display: inline-flex; align-items: center; gap: 7px; padding: 0 9px 0 5px; }
    .switch i { position: relative; width: 26px; height: 16px; border-radius: 999px; background: rgba(255, 255, 255, 0.28); }
    .switch i::after { content: ''; position: absolute; top: 2px; left: 2px; width: 12px; height: 12px; border-radius: 50%; background: #fff; transition: transform 120ms; }
    .switch[aria-checked='true'] i { background: #ff6542; }
    .switch[aria-checked='true'] i::after { transform: translateX(10px); }
    .tray button.done { display: inline-flex; align-items: center; gap: 6px; padding-right: 6px; }
    .tray kbd { padding: 1px 5px; border-radius: 999px; background: rgba(255, 255, 255, 0.16); color: #c9cdd6; font: 600 10.5px/1.5 system-ui, sans-serif; }
    @media (prefers-reduced-motion: reduce) {
      .bar, .sizes, .switch i::after { transition: none; }
      .ring { animation-name: ring-still; }
    }
  `;

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else node.setAttribute(key, value);
    }
    for (const child of children) node.append(child);
    return node;
  }

  function icon(name) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', ICONS[name]);
    svg.append(path);
    return svg;
  }

  /** A toolbar button that shows only an icon; the name doubles as its tooltip. */
  function iconButton(name, label, props = {}) {
    return el('button', { type: 'button', 'aria-label': label, title: label, ...props }, [icon(name)]);
  }

  /** Leaves a tool. Esc does the same, so the key is shown on the button. */
  function doneButton(title) {
    return el('button', { type: 'button', class: 'done', 'aria-label': 'Done', 'aria-keyshortcuts': 'Escape', title: `${title} (Esc)` }, [
      'Done',
      el('kbd', { text: 'Esc' }),
    ]);
  }

  function clock(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = String(total % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
  }

  // ------------------------------------------------------------------ DOM ---

  const host = document.createElement('tapecast-overlay');
  host.style.cssText = 'all: initial; position: fixed; top: 0; left: 0; width: 0; height: 0; z-index: 2147483647;';
  const root = host.attachShadow({ mode: 'closed' });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(CSS);
  root.adoptedStyleSheets = [sheet];

  const countdownNumber = el('span');
  // A click anywhere on the countdown starts the recording at once.
  const countdown = el('div', { class: 'countdown', hidden: '', role: 'status', title: 'Start now' }, [countdownNumber, el('small', { text: 'Click to start now' })]);

  const ink = el('canvas', { class: 'ink', 'aria-hidden': 'true' });
  const rings = el('div', { 'aria-hidden': 'true' });
  const covers = el('div', { 'aria-hidden': 'true' });
  const picker = el('div', { class: 'picker', hidden: '' });
  const pickLabel = el('span');
  const pick = el('div', { class: 'pick', hidden: '' }, [pickLabel]);

  const sizeButtons = {};
  const sizes = el('div', { class: 'sizes', role: 'group', 'aria-label': 'Camera size' });
  for (const [key, label, name] of BUBBLE_SIZES) {
    sizeButtons[key] = el('button', { type: 'button', text: label, 'aria-label': `${name} camera` });
    sizeButtons[key].addEventListener('click', () => setSize(key));
    sizeButtons[key].addEventListener('pointerdown', (event) => event.stopPropagation());
    sizes.append(sizeButtons[key]);
  }
  const frame = el('div', { class: 'frame' });
  const bubble = el('div', { class: 'bubble', hidden: '' }, [sizes, frame]);

  const timer = el('span', { text: '0:00' });
  const stopButton = el('button', { type: 'button', class: 'stop', 'aria-label': 'Stop and save recording', title: 'Stop and save' }, [icon('stop'), timer]);
  const pauseButton = iconButton('pause', 'Pause recording');
  const restartButton = iconButton('restart', 'Restart recording', { 'aria-expanded': 'false' });
  const cancelButton = iconButton('trash', 'Cancel and delete recording', { 'aria-expanded': 'false' });
  const penButton = iconButton('pen', 'Draw on the page', { 'aria-pressed': 'false' });
  const clicksButton = iconButton('clicks', 'Highlight clicks', { 'aria-pressed': 'false' });
  const blurButton = iconButton('blur', 'Blur parts of the page', { 'aria-pressed': 'false' });
  const notesButton = iconButton('notes', 'Open speaker notes');
  const cameraButton = iconButton('camera', 'Camera options', { 'aria-expanded': 'false' });
  const bar = el('div', { class: 'bar', role: 'toolbar', 'aria-label': 'Recording controls' }, [
    stopButton,
    el('span', { class: 'sep' }),
    pauseButton,
    restartButton,
    cancelButton,
    el('span', { class: 'sep' }),
    penButton,
    clicksButton,
    blurButton,
    notesButton,
    cameraButton,
  ]);

  const swatches = PEN_COLORS.map(([value, name]) => {
    const swatch = el('button', { type: 'button', class: 'swatch', 'aria-label': name, title: name, 'aria-pressed': 'false' });
    swatch.style.setProperty('--ink', value);
    swatch.addEventListener('click', () => saveToolPrefs({ penColor: value }));
    return swatch;
  });
  const keepSwitch = el('button', { type: 'button', class: 'switch', role: 'switch', 'aria-checked': 'false', title: 'Keep drawings until you clear them' }, [
    el('i', { 'aria-hidden': 'true' }),
    'Keep',
  ]);
  const clearButton = el('button', { type: 'button', text: 'Clear' });
  const penDone = doneButton('Stop drawing');
  const penTray = el('div', { class: 'group', role: 'group', 'aria-label': 'Drawing' }, [
    el('div', { class: 'colors', role: 'group', 'aria-label': 'Pen color' }, swatches),
    keepSwitch,
    clearButton,
    penDone,
  ]);

  const blurHint = el('p', { text: BLUR_HINT, role: 'status' });
  const unblurAll = el('button', { type: 'button', text: 'Unblur all' });
  const blurDone = doneButton('Stop blurring');
  const blurTray = el('div', { class: 'group', role: 'group', 'aria-label': 'Blur' }, [blurHint, unblurAll, blurDone]);

  const restartYes = el('button', { type: 'button', class: 'strong', text: 'Start over' });
  const restartNo = el('button', { type: 'button', text: 'Keep recording' });
  const restartTray = el('div', { class: 'group', role: 'group', 'aria-label': 'Restart recording' }, [
    el('p', { text: 'Start over? This take will be deleted.' }),
    restartYes,
    restartNo,
  ]);

  const cancelYes = el('button', { type: 'button', class: 'strong', text: 'Delete recording' });
  const cancelNo = el('button', { type: 'button', text: 'Keep recording' });
  const cancelTray = el('div', { class: 'group', role: 'group', 'aria-label': 'Cancel recording' }, [
    el('p', { text: 'Delete this recording? It cannot be undone.' }),
    cancelYes,
    cancelNo,
  ]);

  /** A row of buttons of which one is chosen: [value, text, full name] each. */
  function choices(title, items, onPick) {
    const buttons = Object.fromEntries(
      items.map(([value, text, name]) => {
        const button = el('button', { type: 'button', text, 'aria-label': name, title: name, 'aria-pressed': 'false' });
        button.addEventListener('click', () => onPick(value));
        return [value, button];
      }),
    );
    const group = el('div', { class: 'choices', role: 'group', 'aria-label': title }, [el('span', { text: title, 'aria-hidden': 'true' }), ...Object.values(buttons)]);
    return { group, buttons };
  }
  const sizeChoices = choices('Size', BUBBLE_SIZES.map(([value, text, name]) => [value, text, `${name} bubble`]), (size) => setSize(size));
  const shapeChoices = choices('Shape', BUBBLE_SHAPES, (shape) => saveCameraPrefs({ shape }));
  const backgroundChoices = choices('Background blur', BACKGROUNDS, (background) => saveCameraPrefs({ background }));
  const mirrorSwitch = el('button', { type: 'button', class: 'switch', role: 'switch', 'aria-checked': 'false', title: 'Show the camera like a mirror' }, [
    el('i', { 'aria-hidden': 'true' }),
    'Mirror',
  ]);
  const cameraDone = doneButton('Close camera options');
  // A floating window only changes size by the user dragging its edge: Chrome allows nothing else.
  const floatSize = el('p', { text: 'Drag the floating window’s edge to resize it.' });
  const cameraTray = el('div', { class: 'group', role: 'group', 'aria-label': 'Camera' }, [
    sizeChoices.group,
    floatSize,
    shapeChoices.group,
    backgroundChoices.group,
    mirrorSwitch,
    cameraDone,
  ]);

  const tray = el('div', { class: 'tray', hidden: '' }, [penTray, blurTray, restartTray, cancelTray, cameraTray]);
  const dock = el('div', { class: 'dock', hidden: '' }, [bar, tray]);

  root.append(el('div', { class: 'layer' }, [covers, ink, rings, picker, pick, countdown, bubble, dock]));
  document.documentElement.append(host);

  // ---------------------------------------------------------------- state ---

  let session = null;
  let prefs = { size: 'm', x: null, y: null };
  let toolPrefs = { ...DEFAULT_TOOLS };
  let cameraPrefs = { ...DEFAULT_CAMERA };
  let tool = null; // the open tray: 'draw', 'blur', 'restart', 'cancel', 'camera' or none
  let blurRule = null; // promise: did the browser accept the blur style for this page?
  let cameraFrame = null;
  let pauseIcon = 'pause';
  let countdownTimer = 0;
  let destroyed = false;

  const pen = createPen(ink, () => renderTools());
  const clickRings = createClickRings(rings, host);
  const blur = createBlur({ host, catcher: picker, outline: pick, label: pickLabel, covers, onChange: onBlurChange });

  function control(action) {
    chrome.runtime.sendMessage({ type: 'control', action }).catch(() => {});
  }
  stopButton.addEventListener('click', () => control('stop'));
  pauseButton.addEventListener('click', () => control('toggle-pause'));
  countdown.addEventListener('click', () => control('skip-countdown'));

  // ---------------------------------------------------------------- tools ---

  function saveToolPrefs(patch) {
    toolPrefs = { ...toolPrefs, ...patch };
    chrome.storage.local.set({ tools: toolPrefs }).catch(() => {});
    renderTools();
  }

  /** The camera frame and the popup watch the same key, so a change shows everywhere at once. */
  function saveCameraPrefs(patch) {
    cameraPrefs = { ...cameraPrefs, ...patch };
    chrome.storage.local.set({ camera: cameraPrefs }).catch(() => {});
    renderTools();
  }

  function pressOne(buttons, chosen) {
    for (const [value, button] of Object.entries(buttons)) button.setAttribute('aria-pressed', String(value === chosen));
  }

  function isLive() {
    return session?.status === 'recording' || session?.status === 'paused';
  }

  /** Recorded time so far, without pauses. */
  function elapsedMs() {
    return (session?.elapsedBase || 0) + (session?.runningSince ? Date.now() - session.runningSince : 0);
  }

  function renderTools() {
    const live = isLive();
    penButton.setAttribute('aria-pressed', String(tool === 'draw'));
    blurButton.setAttribute('aria-pressed', String(tool === 'blur'));
    restartButton.setAttribute('aria-expanded', String(tool === 'restart'));
    cancelButton.setAttribute('aria-expanded', String(tool === 'cancel'));
    cameraButton.setAttribute('aria-expanded', String(tool === 'camera'));
    clicksButton.setAttribute('aria-pressed', String(toolPrefs.clickHighlight));
    bar.classList.toggle('busy', !!tool);
    tray.hidden = !tool;
    penTray.hidden = tool !== 'draw';
    blurTray.hidden = tool !== 'blur';
    restartTray.hidden = tool !== 'restart';
    cancelTray.hidden = tool !== 'cancel';
    cameraTray.hidden = tool !== 'camera';

    swatches.forEach((swatch, index) => {
      swatch.setAttribute('aria-pressed', String(PEN_COLORS[index][0] === toolPrefs.penColor));
    });
    keepSwitch.setAttribute('aria-checked', String(toolPrefs.keepStrokes));
    clearButton.disabled = pen.count === 0;
    unblurAll.disabled = blur.count === 0;
    pressOne(sizeChoices.buttons, prefs.size);
    // The browser's own floating window is resized by its edge; the round bubble over other apps takes the size here.
    const inWindow = !!session?.floating && !session.desktop;
    sizeChoices.group.hidden = inWindow;
    floatSize.hidden = !inWindow;
    pressOne(shapeChoices.buttons, cameraPrefs.shape);
    pressOne(backgroundChoices.buttons, cameraPrefs.background);
    mirrorSwitch.setAttribute('aria-checked', String(cameraPrefs.mirror));
    bubble.classList.toggle('rounded', cameraPrefs.shape === 'rounded');

    pen.setColor(toolPrefs.penColor);
    pen.setKeep(toolPrefs.keepStrokes);
    pen.setActive(tool === 'draw');
    clickRings.setEnabled(live && toolPrefs.clickHighlight);
    if (!bubble.hidden) placeBubble(); // the camera options may have opened over it
  }

  /** The blur style has to be added by the service worker, which also says how strong a blur it offers; ask once per page. */
  function requestBlurRule() {
    blurRule ||= chrome.runtime.sendMessage({ type: 'overlay:blur-rule' }).then((reply) => {
      if (reply?.ok) blur.setLevels(reply.levels);
      return !!reply?.ok;
    }, () => false);
    return blurRule;
  }

  /** What the blur tray says: how to use the tool, or what just happened that the user should know. */
  function showBlurHint(result) {
    blurHint.textContent = result === 'refused' ? BLUR_REFUSED : blur.covered ? BLUR_COVERED : BLUR_HINT;
  }

  async function setTool(next) {
    // A tray that closes with the keyboard inside it hands the keyboard back to its button.
    const opener = { draw: penButton, blur: blurButton, restart: restartButton, cancel: cancelButton, camera: cameraButton }[tool];
    const leaving = tray.contains(root.activeElement) ? opener : null;
    tool = next;
    blur.setPicking(false);
    showBlurHint();
    renderTools();
    // A question that deletes the take takes the keyboard to its safe answer.
    if (next === 'restart') restartNo.focus();
    else if (next === 'cancel') cancelNo.focus();
    else if (leaving) leaving.focus();
    if (next !== 'blur') return;
    const ready = await requestBlurRule();
    if (tool !== 'blur' || destroyed) return;
    if (ready) blur.setPicking(true);
    else blurHint.textContent = 'Blur could not be turned on for this page.';
  }

  function toggleTool(name) {
    if (isLive()) setTool(tool === name ? null : name);
  }

  function onBlurChange(result) {
    showBlurHint(result);
    renderTools();
  }

  penButton.addEventListener('click', () => toggleTool('draw'));
  blurButton.addEventListener('click', () => toggleTool('blur'));
  restartButton.addEventListener('click', () => toggleTool('restart'));
  cameraButton.addEventListener('click', () => toggleTool('camera'));
  mirrorSwitch.addEventListener('click', () => saveCameraPrefs({ mirror: !cameraPrefs.mirror }));
  clicksButton.addEventListener('click', () => saveToolPrefs({ clickHighlight: !toolPrefs.clickHighlight }));
  notesButton.addEventListener('click', () => chrome.runtime.sendMessage({ type: 'notes:open' }).catch(() => {}));
  keepSwitch.addEventListener('click', () => saveToolPrefs({ keepStrokes: !toolPrefs.keepStrokes }));
  clearButton.addEventListener('click', () => pen.clear());
  unblurAll.addEventListener('click', () => {
    blur.clear();
    onBlurChange();
  });
  for (const button of [penDone, blurDone, restartNo, cancelNo, cameraDone]) button.addEventListener('click', () => setTool(null));
  restartYes.addEventListener('click', () => {
    setTool(null);
    pen.clear();
    control('restart');
  });
  // Cancelling deletes the take, so it asks first, as restart does; a take of a few seconds goes at once.
  cancelButton.addEventListener('click', () => {
    if (isLive() && elapsedMs() >= CANCEL_ASKS_AFTER_MS) toggleTool('cancel');
    else control('cancel');
  });
  cancelYes.addEventListener('click', () => {
    setTool(null);
    control('cancel');
  });

  // ----------------------------------------------------------------- bubble ---

  function clampPosition() {
    const size = SIZES[prefs.size] || SIZES.m;
    const maxX = Math.max(MARGIN, window.innerWidth - size - MARGIN);
    const maxY = Math.max(MARGIN, window.innerHeight - size - MARGIN);
    const x = prefs.x == null ? MARGIN : prefs.x;
    const y = prefs.y == null ? window.innerHeight - size - MARGIN - 56 : prefs.y;
    return { size, x: Math.min(Math.max(MARGIN, x), maxX), y: Math.min(Math.max(MARGIN, y), maxY) };
  }

  /**
   * While the camera options are open the bubble is shown clear of them, so
   * the change being made can be seen. Its remembered place does not change.
   */
  function clearOfTray(size, x, y) {
    if (tool !== 'camera') return y;
    const box = tray.getBoundingClientRect();
    const covered = x < box.right && x + size > box.left && y < box.bottom && y + size > box.top;
    return covered ? Math.max(MARGIN, box.top - size - 8) : y;
  }

  function placeBubble() {
    const place = clampPosition();
    const { size, x } = place;
    const y = clearOfTray(size, x, place.y);
    bubble.style.width = `${size}px`;
    bubble.style.height = `${size}px`;
    bubble.style.left = `${x}px`;
    bubble.style.top = `${y}px`;
    // Near the top of the window the size buttons go under the bubble instead of off the screen.
    bubble.classList.toggle('high', y < 44);
    pressOne(sizeButtons, prefs.size);
  }

  function savePrefs() {
    chrome.storage.local.set({ bubble: prefs }).catch(() => {});
  }

  function setSize(size) {
    prefs.size = size;
    savePrefs();
    renderTools();
  }

  let drag = null;
  bubble.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    const { x, y } = clampPosition();
    drag = { dx: event.clientX - x, dy: event.clientY - y };
    bubble.setPointerCapture(event.pointerId);
    bubble.classList.add('dragging');
  });
  bubble.addEventListener('pointermove', (event) => {
    if (!drag) return;
    prefs.x = event.clientX - drag.dx;
    prefs.y = event.clientY - drag.dy;
    placeBubble();
  });
  const endDrag = () => {
    if (!drag) return;
    drag = null;
    bubble.classList.remove('dragging');
    const { x, y } = clampPosition();
    prefs.x = x;
    prefs.y = y;
    savePrefs();
  };
  bubble.addEventListener('pointerup', endDrag);
  bubble.addEventListener('pointercancel', endDrag);

  function setCamera(on) {
    if (on && !cameraFrame) {
      cameraFrame = el('iframe', {
        allow: 'camera',
        title: 'Camera',
        src: chrome.runtime.getURL(`camera/camera.html?cam=${encodeURIComponent(session.camId || 'default')}`),
      });
      frame.append(cameraFrame);
    } else if (!on && cameraFrame) {
      cameraFrame.remove(); // unloading the frame releases the camera
      cameraFrame = null;
    }
    bubble.hidden = !on;
    if (on) placeBubble();
  }

  // ----------------------------------------------------------------- render ---

  function render() {
    if (destroyed) return;
    if (!session) return destroy();
    const { status } = session;
    const live = isLive();

    // When a whole window or screen is recorded the bubble follows the user, so
    // only the visible tab holds the camera, unless the camera floats over
    // every app in a window of its own.
    const wantsCamera = session.mode === 'screen+cam' && (live || status === 'countdown') && !session.floating;
    setCamera(wantsCamera && !(session.source === 'desktop' && document.hidden));

    // Hidden by the clock rather than by the next state message, so it is off
    // the page before the recorder starts.
    const remaining = status === 'countdown' ? session.countdownEndsAt - Date.now() : 0;
    countdown.hidden = remaining <= 0;
    if (remaining > 0) {
      countdownNumber.textContent = String(Math.ceil(remaining / 1000));
      clearTimeout(countdownTimer);
      countdownTimer = setTimeout(render, (remaining % 1000) + 5);
    }

    dock.hidden = !(live || status === 'finishing');
    dock.classList.toggle('aside', !!session.desktop);
    bar.classList.toggle('paused', status === 'paused');
    timer.textContent = status === 'finishing' ? 'Saving…' : clock(elapsedMs());
    for (const button of bar.querySelectorAll('button')) button.disabled = !live;
    cameraButton.hidden = session.mode !== 'screen+cam'; // no camera, no camera options
    const wantedIcon = status === 'paused' ? 'play' : 'pause';
    if (wantedIcon !== pauseIcon) {
      pauseIcon = wantedIcon;
      const label = wantedIcon === 'play' ? 'Resume recording' : 'Pause recording';
      pauseButton.replaceChildren(icon(wantedIcon));
      pauseButton.setAttribute('aria-label', label);
      pauseButton.setAttribute('title', label);
    }
    // The tools belong to a take in progress; a countdown or the save closes them.
    if (!live && tool) setTool(null);
    else clickRings.setEnabled(live && toolPrefs.clickHighlight);
  }

  const tick = setInterval(render, 250);
  const onResize = () => {
    if (!bubble.hidden) placeBubble();
    pen.repaint();
  };
  const onVisibility = () => render();
  const onStorage = (changes, area) => {
    if (area !== 'local') return;
    if (changes.bubble?.newValue && !drag) {
      prefs = { ...prefs, ...changes.bubble.newValue };
      renderTools();
    }
    if (changes.camera?.newValue) {
      cameraPrefs = { ...DEFAULT_CAMERA, ...changes.camera.newValue };
      renderTools();
    }
    if (changes.tools?.newValue) {
      toolPrefs = { ...DEFAULT_TOOLS, ...changes.tools.newValue };
      renderTools();
    }
  };
  const onKey = (event) => {
    if (event.key !== 'Escape' || !tool) return;
    // The key leaves the tool; the page should not also act on it.
    event.preventDefault();
    event.stopImmediatePropagation();
    setTool(null);
  };

  /** Takes over what the service worker says about the recording. */
  function adopt(next) {
    // A page the browser had put aside can come back during a later recording.
    // Nothing drawn or blurred in the earlier one belongs to this one.
    if (session && next && next.id !== session.id) {
      setTool(null);
      blur.clear();
      pen.clear();
      blurRule = null;
    }
    session = next;
    render();
    if (!destroyed) renderTools(); // the camera options depend on whether the camera floats
  }

  // Back and Forward bring a whole page back as it was left, overlay included.
  // It heard nothing meanwhile: the recording may have ended, or be another one.
  async function onPageShow(event) {
    if (!event.persisted) return;
    try {
      const hello = await chrome.runtime.sendMessage({ type: 'overlay:hello' });
      if (!destroyed) adopt(hello?.session || null);
    } catch {
      destroy(); // the extension is gone or was reloaded
    }
  }

  function onMessage(message, sender) {
    if (sender.id !== chrome.runtime.id) return;
    if (message?.type === 'overlay:state') {
      adopt(message.session);
    } else if (message?.type === 'overlay:tool') {
      toggleTool(message.tool);
    } else if (message?.type === 'overlay:remove') {
      destroy();
    }
  }

  /** Takes the overlay off the page and undoes everything it changed there. */
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    clearInterval(tick);
    clearTimeout(countdownTimer);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('pageshow', onPageShow);
    document.removeEventListener('visibilitychange', onVisibility);
    chrome.runtime.onMessage.removeListener(onMessage);
    chrome.storage.onChanged.removeListener(onStorage);
    pen.destroy();
    clickRings.destroy();
    blur.destroy();
    host.remove();
    globalThis.__tapecastOverlay = false;
  }

  window.addEventListener('resize', onResize);
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('pageshow', onPageShow);
  document.addEventListener('visibilitychange', onVisibility);
  chrome.runtime.onMessage.addListener(onMessage);
  chrome.storage.onChanged.addListener(onStorage);
  pen.repaint();

  (async () => {
    try {
      const stored = await chrome.storage.local.get(['bubble', 'tools', 'camera']);
      if (stored.bubble) prefs = { ...prefs, ...stored.bubble };
      toolPrefs = { ...DEFAULT_TOOLS, ...(stored.tools || {}) };
      cameraPrefs = { ...DEFAULT_CAMERA, ...(stored.camera || {}) };
      const hello = await chrome.runtime.sendMessage({ type: 'overlay:hello' });
      if (destroyed) return;
      if (!session) session = hello?.session || null;
      renderTools();
      render();
    } catch {
      destroy();
    }
  })();
})();
