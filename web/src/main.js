import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Skin } from './skin.js';
import { Panel } from './panel.js';
import { xrSurfaces, mockRoomSurfaces } from './surfaces.js';
import { Voice } from './voice.js';
import { makeProcedural, customSurfaces, hashString } from './procedural.js';
import { ManualRoom, roomSurfaces } from './manual.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);

// ?emulate installs a fake Quest 2 (see emulate.js). It must exist before
// anything touches navigator.xr, hence the top-level await.
const emulator = params.has('emulate')
  ? await (await import('./emulate.js')).installEmulator(params.get('emulate') || undefined)
  : null;

// ------------------------------------------------------------------ renderer
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
renderer.setClearColor(0x000000, 0); // alpha 0 = passthrough shows through
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.xr.enabled = true;
renderer.xr.setReferenceSpaceType('local-floor');
$('stage').appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(70, 1, 0.05, 50);
// Quest 2 exposes no light estimation, so the skin's lighting is matched to the
// room by hand with the brightness control.
const LIGHT = { sky: 2.6, sun: 1.2 };
const sky = new THREE.HemisphereLight(0xffffff, 0x9090a0, LIGHT.sky);
scene.add(sky);
const sun = new THREE.DirectionalLight(0xffffff, LIGHT.sun);
sun.position.set(1, 3, 2);
scene.add(sun);

const controls = new OrbitControls(camera, renderer.domElement);
function resetDesktopCamera() {
  camera.position.set(1.9, 1.6, 1.7);
  controls.target.set(-0.4, 1.1, -0.8);
  controls.update();
}
resetDesktopCamera();

function resize() {
  if (renderer.xr.isPresenting) return;
  const { clientWidth: w, clientHeight: h } = $('stage');
  renderer.setSize(w, h);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
addEventListener('resize', resize);
resize();

// ------------------------------------------------------------- state + skin
let styles = [];
const ALL_SURFACES = { wall: true, floor: true, ceiling: true, furniture: true };
const NO_OVERRIDES = { wall: null, floor: null, ceiling: null, furniture: null };
let state = {
  styleId: null, prompt: '', opacity: 0.9, brightness: 1, keepOpenings: true, variant: 0,
  surfaces: ALL_SURFACES, overrides: NO_OVERRIDES, recent: [],
};
// Which surfaces the next style pick applies to: 'all' or one kind. Local to this
// client (picking where to aim is not a shared setting; the result is).
let target = 'all';
let diag = '';
let statusText = '';
let session = null;
let scanUsed = false;
let canScan = false;

const STATUS = {
  generating: (s) => `AI 生成中 ${s.done}/${s.total}`,
  ai: () => 'AI 贴图已就绪',
  offline: () => '未连接 AI 后端 · 使用程序化贴图',
  limited: () => '已达每小时云端生成上限 · 使用程序化贴图',
  error: (s) => `AI 出错：${s.message}`,
};

const skin = new Skin(renderer, (s) => {
  statusText = STATUS[s.phase](s);
  refreshUi();
});
scene.add(skin.group);

// A style reference ("ref") is a preset id or "prompt:<text>" for a custom prompt.
const mainRef = () => (state.styleId === 'custom' ? `prompt:${state.prompt}` : state.styleId);
/** The style shown on one kind of surface. */
const styleOf = (kind) => state.overrides[kind] ?? mainRef();
/** What the style picker highlights: the style of whatever the next pick applies to. */
const shownRef = () => (target === 'all' ? mainRef() : styleOf(target));

function resolveStyle(ref) {
  if (ref?.startsWith('prompt:')) return { id: `custom:${ref.slice(7)}`, prompt: ref.slice(7) };
  return styles.find((x) => x.id === ref) ?? styles[0];
}

/** Small preview tile of a style (its procedural wall texture), cached per ref. */
const swatches = new Map();
function swatchOf(ref) {
  if (!swatches.has(ref)) {
    const style = resolveStyle(ref);
    const full = makeProcedural(style.surfaces ?? customSurfaces(style.prompt), 'wall', style.accent, hashString(style.id));
    const small = document.createElement('canvas');
    small.width = small.height = 128;
    small.getContext('2d').drawImage(full, 0, 0, 128, 128);
    swatches.set(ref, small);
  }
  return swatches.get(ref);
}

/** The pickable styles: presets, then recent custom prompts (current one first). */
function choices() {
  const prompts = [...new Set([...(state.styleId === 'custom' ? [state.prompt] : []), ...state.recent])].slice(0, 4);
  return [
    ...styles.map((s) => ({ ref: s.id, name: s.name, accent: s.accent, action: 'style', arg: s.id })),
    ...prompts.map((p) => ({ ref: `prompt:${p}`, name: p, accent: '#ffffff', action: 'prompt', arg: p })),
  ].map((c) => ({ ...c, swatch: swatchOf(c.ref) }));
}

function applyState(next) {
  state = {
    ...next, surfaces: { ...ALL_SURFACES, ...next.surfaces }, overrides: { ...NO_OVERRIDES, ...next.overrides }, recent: next.recent ?? [],
  };
  skin.setEnabled(state.surfaces);
  if (styles.length) {
    skin.setStyles(Object.fromEntries(Object.keys(ALL_SURFACES).map((kind) => [kind, resolveStyle(styleOf(kind))])), state.variant);
  }
  skin.setOpacity(next.opacity);
  sky.intensity = LIGHT.sky * next.brightness;
  sun.intensity = LIGHT.sun * next.brightness;
  skin.setKeepOpenings(next.keepOpenings);
  refreshUi();
}

// Apply locally first (works even if the server hiccups), then share with every
// other connected client. Echoes are ignored while our own update is in flight.
let pending = 0;
async function pushState(patch) {
  applyState({ ...state, ...patch });
  pending++;
  try {
    const res = await fetch('/api/state', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch),
    });
    const confirmed = await res.json();
    if (pending === 1 && res.ok) applyState(confirmed);
  } catch { /* offline: keep the local state */ } finally {
    pending--;
  }
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// The headset has no visible console, so errors and what WebXR reports are sent
// to the server, which prints them in the terminal on the computer.
function report(msg) {
  try {
    navigator.sendBeacon('/api/log', JSON.stringify({ msg }));
  } catch { /* diagnostics must never break the app */ }
}
addEventListener('error', (e) => report(`error: ${e.message} @ ${e.filename}:${e.lineno}`));
addEventListener('unhandledrejection', (e) => report(`unhandled rejection: ${e.reason?.stack ?? e.reason}`));

function act(action, arg) {
  if (action === 'style') {
    // "All" sets the main style and clears per-surface picks; a kind overrides just that kind.
    if (target === 'all') pushState({ styleId: arg, overrides: NO_OVERRIDES });
    else pushState({ overrides: { ...state.overrides, [target]: arg === mainRef() ? null : arg } });
  }
  else if (action === 'prompt') {
    const prompt = arg.replace(/\s+/g, ' ').trim().slice(0, 300);
    if (!prompt) return;
    if (target === 'all') pushState({ prompt, styleId: 'custom', overrides: NO_OVERRIDES });
    else pushState({ overrides: { ...state.overrides, [target]: `prompt:${prompt}` } });
  }
  else if (action === 'target') {
    target = arg;
    refreshUi();
  }
  else if (action === 'opacity') pushState({ opacity: clamp(Math.round((state.opacity + arg) * 10) / 10, 0.1, 1) });
  else if (action === 'brightness') pushState({ brightness: clamp(Math.round((state.brightness + arg) * 10) / 10, 0.3, 1.5) });
  else if (action === 'surface') pushState({ surfaces: { ...state.surfaces, [arg]: !state.surfaces[arg] } });
  else if (action === 'openings') pushState({ keepOpenings: !state.keepOpenings });
  else if (action === 'reroll') pushState({ variant: state.variant + 1 });
  else if (action === 'hide') panel.mesh.visible = false;
  else if (action === 'manual') {
    if (manual.room) return manual.clear();
    manual.start();
    panel.mesh.visible = false;
    skin.group.visible = false; // the real floor and corners must be visible to mark them
  }
  else if (action === 'keyboard') $('prompt').focus(); // raises the system keyboard in-headset
  else if (action === 'voice') voice.toggle();
  else if (action === 'scan') {
    scanUsed = true; // the browser allows one room capture per session
    session?.initiateRoomCapture?.().catch((err) => console.warn('room capture failed', err));
    refreshUi();
  }
}

// ------------------------------------------------------------------- 2D page
function refreshUi() {
  $('status').textContent = statusText;
  const shown = shownRef();
  const items = choices();
  const box = $('styles');
  if (box.dataset.refs !== items.map((c) => c.ref).join('\n')) { // rebuild only when the list changes
    box.dataset.refs = items.map((c) => c.ref).join('\n');
    box.replaceChildren(...items.map((c) => {
      const btn = document.createElement('button');
      btn.textContent = c.name;
      btn.title = c.name;
      btn.dataset.ref = c.ref;
      btn.style.setProperty('--accent', c.accent);
      btn.style.backgroundImage = `linear-gradient(rgba(14,16,24,.55), rgba(14,16,24,.55)), url(${c.swatch.toDataURL()})`;
      btn.onclick = () => act(c.action, c.arg);
      return btn;
    }));
  }
  for (const btn of box.children) btn.classList.toggle('active', btn.dataset.ref === shown);
  $('target').value = target;
  $('opacity').value = state.opacity;
  $('opacity-value').textContent = `${Math.round(state.opacity * 100)}%`;
  $('brightness').value = state.brightness;
  $('brightness-value').textContent = `${Math.round(state.brightness * 100)}%`;
  $('openings').checked = state.keepOpenings;
  for (const box of $('surfaces').querySelectorAll('input')) box.checked = state.surfaces[box.value];
  if (document.activeElement !== $('prompt')) $('prompt').value = state.prompt;
  $('voice').hidden = !voice.available;
  $('voice').textContent = VOICE_LABEL[voice.phase];
  $('voice-note').textContent = voice.note;
  panel.set({ diag: session && fps ? `${fps} fps · ${diag}` : diag, choices: items, shown, state, target, status: voice.note || statusText, voice: voice.available ? VOICE_LABEL[voice.phase] : null, canScan, canType: Boolean(session?.isSystemKeyboardSupported), hasManualRoom: Boolean(manual.room) });
}

function buildUi() {
  $('prompt-form').onsubmit = (e) => {
    e.preventDefault();
    applyPrompt();
  };
  // In a session the keyboard is dismissed without a form submit, so apply on change.
  $('prompt').onchange = () => session && applyPrompt();
  $('opacity').oninput = (e) => pushState({ opacity: Number(e.target.value) });
  $('brightness').oninput = (e) => pushState({ brightness: Number(e.target.value) });
  $('surfaces').onchange = (e) => act('surface', e.target.value);
  $('openings').onchange = (e) => pushState({ keepOpenings: e.target.checked });
  $('reroll').onclick = () => act('reroll');
  $('voice').onclick = () => act('voice');
  $('target').onchange = (e) => act('target', e.target.value);
  $('enter').onclick = enterAR;
}

const VOICE_LABEL = { idle: '🎤 说出风格', listening: '正在听…再按结束', transcribing: '识别中…' };
const voice = new Voice({
  onText(text) {
    $('prompt').value = text;
    applyPrompt();
  },
  onChange(v) {
    if (v.note.startsWith('语音出错')) report(v.note);
    refreshUi();
  },
});

function applyPrompt() {
  const prompt = $('prompt').value.trim();
  if (!prompt) return $('prompt').focus();
  act('prompt', prompt);
}

// ------------------------------------------------------------- in-headset UI
const panel = new Panel(act);
panel.mesh.visible = false;
scene.add(panel.mesh);

// Marking the room by hand, for when the system supplies no (or wrong) room data.
const manual = new ManualRoom((event) => {
  skin.group.visible = true;
  if (session) panel.placeInFrontOf(camera);
  if (event === 'done') {
    report(`manual room: ${manual.corners.length} corners, height ${manual.height.toFixed(2)} m`);
    anchorPending = true; // anchors can only be created inside a frame callback
  }
  if (event === 'cleared') forgetRoom();
  refreshUi();
});
scene.add(manual.group);

// ---- Keeping the marked room across sessions.
// 'local-floor' coordinates are only meaningful within one session (the origin
// moves on recenter and between sessions), so the room is tied to a persistent
// spatial anchor created at the origin it was marked in. The outline is stored in
// localStorage relative to that anchor; next session the headset restores the
// anchor wherever that spot now is, and the room is placed through its pose.
// Uses Meta's persistent-anchor extension; without it the room lasts one session.
const ROOM_KEY = 'restyle.manualRoom';
let roomAnchor = null;
let anchorPending = false;
const anchorMatrix = new THREE.Matrix4(), surfaceMatrix = new THREE.Matrix4();

async function persistRoom(frame, refSpace) {
  try {
    if (!frame.createAnchor) return report('room not saved: anchors unavailable');
    const outline = manual.corners.map((c) => [c.x, c.z]);
    const height = manual.height;
    const anchor = await frame.createAnchor(new XRRigidTransform(), refSpace);
    roomAnchor = anchor;
    if (!anchor.requestPersistentHandle) return report('room not saved: persistent anchors unavailable');
    const uuid = await anchor.requestPersistentHandle();
    localStorage.setItem(ROOM_KEY, JSON.stringify({ uuid, outline, height }));
    report('manual room saved with a persistent anchor');
  } catch (err) {
    report(`room not saved: ${err.message}`);
  }
}

async function restoreRoom(xrSession) {
  let saved;
  try {
    saved = JSON.parse(localStorage.getItem(ROOM_KEY));
  } catch { /* corrupt entry: treated as absent */ }
  if (!saved || !xrSession.restorePersistentAnchor) return;
  try {
    const anchor = await xrSession.restorePersistentAnchor(saved.uuid);
    if (session !== xrSession || manual.room || manual.active) return; // left, or already re-marked
    roomAnchor = anchor;
    manual.load(saved.outline, saved.height);
    report(`manual room restored: ${saved.outline.length} corners`);
    refreshUi();
  } catch (err) {
    localStorage.removeItem(ROOM_KEY); // the headset no longer knows this anchor (e.g. room data was reset)
    report(`saved room dropped: ${err.message}`);
  }
}

function forgetRoom() {
  try {
    const saved = JSON.parse(localStorage.getItem(ROOM_KEY));
    if (saved && session?.deletePersistentAnchor) session.deletePersistentAnchor(saved.uuid).catch(() => {});
  } catch { /* nothing usable stored */ }
  localStorage.removeItem(ROOM_KEY);
  roomAnchor?.delete?.();
  roomAnchor = null;
  anchorPending = false;
}

/** The marked room for this frame, moved to wherever its anchor is now. */
function manualSurfaces(frame, refSpace) {
  if (!manual.room) return null;
  const pose = roomAnchor && frame.getPose(roomAnchor.anchorSpace, refSpace);
  if (!pose) return manual.room;
  anchorMatrix.fromArray(pose.transform.matrix);
  return manual.room.map((s) => ({
    ...s, matrix: surfaceMatrix.fromArray(s.matrix).premultiply(anchorMatrix).toArray(),
  }));
}

const raycaster = new THREE.Raycaster();
function rayOf(controller) {
  raycaster.ray.origin.setFromMatrixPosition(controller.matrixWorld);
  raycaster.ray.direction.set(0, 0, -1).transformDirection(controller.matrixWorld);
  return raycaster.ray;
}
function panelHit(controller) {
  if (!panel.mesh.visible || !controller.visible) return null;
  rayOf(controller);
  return raycaster.intersectObject(panel.mesh)[0] ?? null;
}

const rayGeometry = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 0, -1)]);
const controllers = [0, 1].map((i) => {
  const c = renderer.xr.getController(i);
  const ray = new THREE.Line(rayGeometry, new THREE.LineBasicMaterial({ color: 0xffffff }));
  ray.scale.z = 1.5;
  c.add(ray);
  c.addEventListener('selectstart', () => {
    // Works for controllers (trigger) and tracked hands (pinch) alike. With the
    // panel hidden, any select brings it back — hands have no squeeze button.
    if (manual.active) return manual.select(rayOf(c));
    if (!panel.mesh.visible) return panel.placeInFrontOf(camera);
    const hit = panelHit(c);
    if (hit) panel.click(hit.uv);
  });
  c.addEventListener('squeezestart', () => {
    if (manual.active) return manual.cancel();
    if (panel.mesh.visible) panel.mesh.visible = false;
    else panel.placeInFrontOf(camera);
  });
  scene.add(c);
  return c;
});

// ------------------------------------------------------------------------ XR
let placePanel = false;
let sessionFrames = 0;
let sessionStart = 0;

async function enterAR() {
  try {
    session = await navigator.xr.requestSession('immersive-ar', {
      requiredFeatures: ['local-floor'],
      optionalFeatures: ['plane-detection', 'mesh-detection', 'hand-tracking', 'anchors'],
    });
  } catch (err) {
    $('xr-note').textContent = `无法进入 AR：${err.message}`;
    report(`requestSession failed: ${err.name}: ${err.message}`);
    return;
  }
  controls.enabled = false;
  scanUsed = false;
  placePanel = true;
  sessionFrames = 0;
  sessionStart = performance.now();
  report(`session started | features: ${session.enabledFeatures?.join(', ') ?? 'not reported'} | ` +
    `system keyboard: ${Boolean(session.isSystemKeyboardSupported)} | ${navigator.userAgent}`);
  session.addEventListener('inputsourceschange', () => {
    const sources = [...session.inputSources].map((s) => `${s.handedness} ${s.hand ? 'hand' : 'controller'}`);
    report(`input sources: ${sources.join(', ') || 'none'}`);
  });
  session.addEventListener('end', () => {
    report('session ended');
    diag = '';
    fps = fpsSince = fpsFrames = 0;
    if (manual.active) manual.cancel();
    manual.room = null; // this session's coordinates are gone; restoreRoom() brings it back via its anchor
    roomAnchor = null;
    anchorPending = false;
    session = null;
    canScan = false;
    panel.mesh.visible = false;
    controls.enabled = true;
    resetDesktopCamera();
    resize();
  });
  await renderer.xr.setSession(session);
  restoreRoom(session);
  refreshUi();
}

const FALLBACK_FLOOR = {
  id: 'fallback-floor', label: 'floor', version: 0, matrix: new THREE.Matrix4().toArray(),
  polygon: [{ x: -3, z: -3 }, { x: 3, z: -3 }, { x: 3, z: 3 }, { x: -3, z: 3 }],
};
// ?manual previews a hand-marked (L-shaped) room on the desktop instead of the mock room.
const mockRoom = params.has('manual')
  ? roomSurfaces([[-2.5, -2], [2.5, -2], [2.5, 0.5], [0.5, 0.5], [0.5, 2], [-2.5, 2]].map(([x, z]) => ({ x, z })), 2.4)
  : mockRoomSurfaces();
const DEBUG_PANEL = params.has('panel');

/** e.g. "平面 6 · 网格 1 (wall×4 floor×1 table×1 couch×1)" — shown on the panel and logged. */
function describe(surfaces) {
  const labels = new Map();
  for (const s of surfaces) labels.set(s.label ?? '无标签', (labels.get(s.label ?? '无标签') ?? 0) + 1);
  const planes = surfaces.filter((s) => s.polygon).length;
  const detail = [...labels].map(([label, n]) => `${label}×${n}`).join(' ');
  return `平面 ${planes} · 网格 ${surfaces.length - planes}${detail ? ` (${detail})` : ''}`;
}

function xrFrame(frame) {
  const refSpace = renderer.xr.getReferenceSpace();
  const detected = xrSurfaces(frame, refSpace);
  if (anchorPending) {
    anchorPending = false;
    persistRoom(frame, refSpace);
  }
  // A hand-marked room overrides the system's planes until it is cleared.
  const surfaces = manualSurfaces(frame, refSpace) ?? detected;
  manual.update(camera, controllers.filter((c) => c.visible).map((c) => rayOf(c).clone()));
  // No room data (Space Setup not done, or permission denied): skin at least the
  // floor, and after a grace period offer to launch the system room scan.
  const empty = surfaces.length === 0;
  const summary = describe(surfaces);
  if (summary !== diag) {
    diag = summary;
    report(`surfaces: ${summary}`);
    refreshUi();
  }
  skin.sync(empty ? [FALLBACK_FLOOR] : surfaces);
  const offerScan = empty && !scanUsed && performance.now() - sessionStart > 3000 &&
    typeof session.initiateRoomCapture === 'function';
  if (offerScan !== canScan) {
    canScan = offerScan;
    refreshUi();
  }

  // `camera` only receives the headset pose inside renderer.render(), so on the
  // session's first frame it still holds the desktop pose: wait one frame.
  if (placePanel && sessionFrames++ > 0) {
    placePanel = false;
    panel.placeInFrontOf(camera);
  }
  const hits = controllers.map(panelHit).filter(Boolean).sort((a, b) => a.distance - b.distance);
  panel.pointer(hits[0]?.uv ?? null);
  measureFps();
}

// Frame rate, shown on the panel and logged: Quest 2 runs at 72 Hz, and a lower
// number here means the skin is too heavy for the headset.
let fps = 0, fpsFrames = 0, fpsSince = 0, fpsReported = 0;
function measureFps() {
  const now = performance.now();
  if (!fpsSince) fpsSince = now;
  fpsFrames++;
  if (now - fpsSince < 2000) return;
  const value = Math.round(fpsFrames * 1000 / (now - fpsSince));
  fpsFrames = 0;
  fpsSince = now;
  if (Math.abs(value - fps) >= 3) { // avoid redrawing the panel for noise
    fps = value;
    refreshUi();
  }
  if (now - fpsReported > 30_000) {
    fpsReported = now;
    report(`perf: ${value} fps`);
  }
}

let lastTime = performance.now();
renderer.setAnimationLoop((_, frame) => {
  const now = performance.now();
  const dt = Math.min(0.1, (now - lastTime) / 1000);
  lastTime = now;
  if (frame && session) xrFrame(frame);
  else {
    skin.sync(mockRoom);
    controls.update();
    if (DEBUG_PANEL) panel.placeInFrontOf(camera); // ?panel — inspect the headset UI on desktop
  }
  skin.update(dt);
  renderer.render(scene, camera);
});

// ---------------------------------------------------------------------- boot
async function boot() {
  const info = await (await fetch('/api/info')).json();
  styles = info.styles;
  voice.server = Boolean(info.speech);
  buildUi();
  applyState(info.state);
  $('quest-url').textContent = info.questUrls.join('  或  ') || '（未找到局域网地址）';

  new EventSource('/api/events').onmessage = (e) => {
    if (pending === 0) applyState(JSON.parse(e.data));
  };

  const supported = await navigator.xr?.isSessionSupported?.('immersive-ar').catch(() => false);
  $('enter').disabled = !supported;
  $('xr-note').textContent = supported
    ? '戴好头显后点击进入。首次使用请先在 设置 → 物理空间 → 空间设置 里录入房间。'
    : !isSecureContext
      ? '此页面不是 HTTPS，WebXR 不可用。请在 Quest 浏览器打开上面的 https 地址。'
      : '当前浏览器不支持 WebXR AR —— 这里是桌面预览（模拟房间），可用来试风格和遥控头显。';
}
// Handles for the scripted simulation (tools/simulate.mjs).
if (emulator) {
  window.__sim = { device: emulator, THREE, skin, panel, manual, camera, controllers, getState: () => state, getSession: () => session, getRoomAnchor: () => roomAnchor };
}

boot().catch((err) => {
  $('status').textContent = `启动失败：${err.message}`;
});
