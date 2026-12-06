// End-to-end simulation of the headset experience on a desktop machine.
//
//   node tools/simulate.mjs            run the scenario, assert each step
//   node tools/simulate.mjs --record   also record docs/demo.mp4 + docs/demo.gif
//
// Drives the real app in headless Chrome through Meta's WebXR emulator (IWER,
// Quest 2 profile) and a captured synthetic room: enters AR, then moves the
// emulated head and controller to use the app exactly as a person would — the
// only way in is aiming the controller ray and pulling the trigger.
// This is an emulator, not a headset: it checks our logic against the WebXR API,
// not tracking quality, passthrough alignment or performance on the device.

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { startFakeWhisper } from './fake-sd.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const RECORD = process.argv.includes('--record');
const PORT = 18700 + (process.pid % 200) * 2;
const SIZE = { width: 1280, height: 720 };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'restyle-sim-'));

// ---------------------------------------------------------------- in the page
// Everything here runs in the browser. `__sim` is exposed by main.js under ?emulate.
function installDriver() {
  const s = window.__sim, T = s.THREE, device = s.device;
  let mode = 'controller';
  let hand = device.controllers.right; // the tracked input we aim and press with: controller or bare hand
  const FORWARD = new T.Vector3(0, 0, -1);
  const HAND_OFFSET = { right: new T.Vector3(0.22, -0.22, -0.38), left: new T.Vector3(-0.22, -0.3, -0.3) };
  let yaw = 0, pitch = 0;

  const frames = (n = 3) => new Promise((done) => {
    const step = () => (n-- > 0 ? requestAnimationFrame(step) : done());
    step();
  });
  const tween = (ms, fn) => new Promise((done) => {
    const start = performance.now();
    const step = () => {
      const t = Math.min(1, (performance.now() - start) / Math.max(1, ms));
      fn(t * t * (3 - 2 * t));
      t < 1 ? requestAnimationFrame(step) : done();
    };
    step();
  });
  const threeQ = (q) => new T.Quaternion(q.x, q.y, q.z, q.w);
  const headQ = (y, p) => new T.Quaternion().setFromEuler(new T.Euler(p, y, 0, 'YXZ'));

  function poseBody(y, p) {
    const q = headQ(y, p);
    device.quaternion.set(q.x, q.y, q.z, q.w);
    const body = new T.Quaternion().setFromEuler(new T.Euler(0, y, 0)); // hands follow the torso, not the gaze
    for (const side of ['left', 'right']) {
      const pos = HAND_OFFSET[side].clone().applyQuaternion(body).add(device.position);
      device.controllers[side].position.set(pos.x, pos.y, pos.z);
      device.hands[side].position.set(pos.x, pos.y, pos.z);
    }
    const lq = new T.Quaternion().setFromEuler(new T.Euler(-0.5, y, 0, 'YXZ')); // left hand rests, pointing down
    device.controllers.left.quaternion.set(lq.x, lq.y, lq.z, lq.w);
    device.hands.left.quaternion.set(lq.x, lq.y, lq.z, lq.w);
  }

  /** Turn the head (degrees). The hands come along. */
  async function look(yawDeg, pitchDeg = 0, ms = 700) {
    const y0 = yaw, p0 = pitch, y1 = (yawDeg * Math.PI) / 180, p1 = (pitchDeg * Math.PI) / 180;
    await tween(ms, (t) => poseBody(y0 + (y1 - y0) * t, p0 + (p1 - p0) * t));
    yaw = y1;
    pitch = p1;
    await frames(2);
  }

  /** The app-side controller object that follows the emulated right hand. */
  function appController() {
    const p = new T.Vector3(hand.position.x, hand.position.y, hand.position.z);
    const dist = (c) => c.getWorldPosition(new T.Vector3()).distanceTo(p);
    return s.controllers.filter((c) => c.visible).sort((a, b) => dist(a) - dist(b))[0];
  }

  /** Rotate the right controller until the app's ray passes through `target` (world space). */
  async function aim(target, ms = 500) {
    for (let pass = 0; pass < 3; pass++) {
      const c = appController();
      const rayQ = c.getWorldQuaternion(new T.Quaternion());
      const from = threeQ(hand.quaternion);
      const offset = from.clone().invert().multiply(rayQ); // target-ray space relative to the device pose
      const dir = target.clone().sub(c.getWorldPosition(new T.Vector3())).normalize();
      const to = new T.Quaternion().setFromUnitVectors(FORWARD, dir).multiply(offset.invert());
      await tween(pass === 0 ? ms : 0, (t) => {
        const q = from.clone().slerp(to, t);
        hand.quaternion.set(q.x, q.y, q.z, q.w);
      });
      await frames(3);
    }
  }

  /** Put the controllers down and use bare hands (or pick them back up). */
  async function useInput(next) {
    mode = next;
    device.primaryInputMode = next;
    hand = next === 'hand' ? device.hands.right : device.controllers.right;
    poseBody(yaw, pitch);
    await frames(8);
  }

  /** Pull the trigger / squeeze the grip; with bare hands, "trigger" is a pinch. */
  async function press(button, hold = 5) {
    const set = (v) => (mode === 'hand' ? hand.updatePinchValue(v) : hand.updateButtonValue(button, v));
    set(1);
    await frames(hold);
    set(0);
    await frames(hold);
  }

  /** World-space centre of a panel button, found the way a user would: by what it does. */
  function buttonCentre(action, arg) {
    const b = s.panel.buttons.find((x) => x.action === action && (arg === undefined || x.arg === arg));
    if (!b) throw new Error(`panel has no button ${action} ${arg ?? ''}`);
    const { width: W, height: H } = s.panel.canvas;
    const { width, height } = s.panel.mesh.geometry.parameters;
    const local = new T.Vector3(((b.x + b.w / 2) / W - 0.5) * width, (0.5 - (b.y + b.h / 2) / H) * height, 0);
    return s.panel.mesh.localToWorld(local);
  }

  async function click(action, arg, ms = 550) {
    await aim(buttonCentre(action, arg), ms);
    await frames(4); // let the hover highlight show
    await press('trigger');
  }

  const aimXYZ = (x, y, z, ms) => aim(new T.Vector3(x, y, z), ms);

  async function aimAndPull(x, y, z, ms = 650) {
    await aim(new T.Vector3(x, y, z), ms);
    await frames(6);
    await press('trigger');
  }

  function snapshot() {
    const kinds = {};
    for (const e of s.skin.meshes.values()) kinds[e.kind] = (kinds[e.kind] ?? 0) + 1;
    const head = s.camera.getWorldPosition(new T.Vector3());
    const gaze = s.camera.getWorldDirection(new T.Vector3());
    const toPanel = s.panel.mesh.position.clone().sub(head);
    const openings = [...s.skin.meshes.values()].filter((e) => e.kind === 'opening');
    return {
      session: Boolean(s.getSession()), state: s.getState(), kinds,
      skinVisible: s.skin.group.visible,
      shown: Object.fromEntries(['wall', 'floor', 'ceiling', 'furniture', 'opening'].map((kind) => [kind,
        [...s.skin.meshes.values()].filter((e) => e.kind === kind).every((e) => e.mesh.visible)])),
      panel: {
        visible: s.panel.mesh.visible, distance: toPanel.length(),
        // how far off the (horizontal) gaze direction the panel sits, in degrees
        offAxis: Math.atan2(gaze.x * toPanel.z - gaze.z * toPanel.x, gaze.x * toPanel.x + gaze.z * toPanel.z) * 180 / Math.PI,
        buttons: s.panel.buttons.filter((b) => !b.passive).map((b) => `${b.action}:${b.arg ?? ''}`),
        diag: s.panel.model.diag,
        swatches: s.panel.buttons.filter((b) => b.swatch).length,
      },
      openingsAreHoles: openings.length > 0 && openings.every((e) => e.mesh.material === s.skin.hole),
      manual: { phase: s.manual.phase, corners: s.manual.corners.length, height: s.manual.height, surfaces: s.manual.room?.length ?? 0 },
      focused: document.activeElement?.id ?? null,
      roomSaved: localStorage.getItem('restyle.manualRoom') !== null, roomAnchored: Boolean(s.getRoomAnchor()),
      inputs: [...(s.getSession()?.inputSources ?? [])].map((i) => `${i.handedness} ${i.hand ? 'hand' : 'controller'}`),
      styleKeys: { ...s.skin.keys },
      // How far each kind's normal map leans away from flat (0 = no relief at all).
      relief: Object.fromEntries(Object.entries(s.skin.materials).map(([kind, mat]) => {
        if (!mat.normalMap) return [kind, -1];
        const ctx = mat.normalMap.image.getContext('2d');
        const d = ctx.getImageData(0, 0, 64, 64).data;
        let sum = 0;
        for (let i = 0; i < d.length; i += 4) sum += Math.abs(d[i] - 128) + Math.abs(d[i + 1] - 128);
        return [kind, Math.round(sum / (d.length / 4))];
      })),
      // Mean brightness (0-255) of each kind's current texture: catches blank textures.
      luma: Object.fromEntries(Object.entries(s.skin.materials).map(([kind, mat]) => {
        const c = document.createElement('canvas');
        c.width = c.height = 32;
        const ctx = c.getContext('2d');
        ctx.drawImage(mat.map.image, 0, 0, 32, 32);
        const d = ctx.getImageData(0, 0, 32, 32).data;
        let sum = 0;
        for (let i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] + d[i + 2];
        return [kind, Math.round(sum / (d.length / 4) / 3)];
      })),
    };
  }

  function caption(text) {
    let el = document.getElementById('sim-caption');
    if (!el) {
      el = document.createElement('div');
      el.id = 'sim-caption';
      el.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;padding:14px 22px;' +
        'font:600 24px/1.3 system-ui,"PingFang SC",sans-serif;color:#fff;background:linear-gradient(transparent,rgba(0,0,0,.75));pointer-events:none';
      const tag = document.createElement('div');
      tag.textContent = '仿真演示 · Meta IWER 模拟的 Quest 2 + 合成房间（非真机录制，贴图为程序化占位）';
      tag.style.cssText = 'position:fixed;left:14px;top:12px;z-index:2147483647;padding:5px 12px;border-radius:8px;' +
        'font:14px system-ui,"PingFang SC",sans-serif;color:#fff;background:rgba(0,0,0,.6);pointer-events:none';
      document.body.append(el, tag);
    }
    el.textContent = text;
  }

  poseBody(0, 0);
  window.__drive = { frames, look, aim, aimXYZ, useInput, press, click, aimAndPull, snapshot, caption };
}

// --------------------------------------------------------------------- runner
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? `  — ${detail}` : ''}`);
}

// A stand-in speech-to-text server: whatever the (fake) microphone picks up, it
// "hears" this phrase, so the voice flow can be checked end to end.
const SPOKEN = 'neon jellyfish forest';
const whisper = await startFakeWhisper(0, `${SPOKEN}。`);

const server = spawn(process.execPath, ['server/index.mjs'], {
  cwd: ROOT, stdio: 'ignore',
  env: {
    ...process.env, PORT, HTTPS_PORT: PORT + 1, CACHE_DIR: path.join(tmp, 'cache'),
    SD_URL: 'http://127.0.0.1:9', IMAGE_API_KEY: '', OPENAI_API_KEY: '', // offline: procedural textures only
    WHISPER_URL: whisper.url,
  },
});
process.on('exit', () => server.kill()); // never leave it running, even after a crash
const base = `http://127.0.0.1:${PORT}`;
for (let i = 0; i < 50; i++) {
  if (await fetch(`${base}/api/info`).then((r) => r.ok, () => false)) break;
  await new Promise((r) => setTimeout(r, 100));
}

const browser = await chromium.launch({
  channel: 'chrome', headless: true, args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist',
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'], // a synthetic microphone
});
const context = await browser.newContext({
  viewport: SIZE, ...(RECORD ? { recordVideo: { dir: tmp, size: SIZE } } : {}),
});
const page = await context.newPage();
const recordingStart = Date.now();
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));

const drive = (fn, ...args) => page.evaluate(([name, a]) => window.__drive[name](...a), [fn, args]);
const snap = () => drive('snapshot');
const say = (text) => drive('caption', text);
const pause = (ms) => page.waitForTimeout(RECORD ? ms : Math.min(ms, 150));
let enteredAt = 0;

try {
  await page.goto(`${base}/?emulate`);
  await page.waitForFunction(() => window.__sim && !document.getElementById('enter').disabled, null, { timeout: 20_000 });
  // Full-frame view for the recording; the 2D page is irrelevant inside the headset.
  // (Moved off-screen rather than hidden, so the prompt field can still take focus.)
  await page.addStyleTag({ content: 'aside { position: fixed !important; left: -9999px } #legend { display: none }' });
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  await page.evaluate(installDriver);

  // ---- 1. enter AR
  await page.evaluate(() => document.getElementById('enter').click());
  await page.waitForFunction(() => window.__sim.getSession() && window.__sim.panel.mesh.visible, null, { timeout: 10_000 });
  enteredAt = Date.now();
  await say('进入 AR：系统房间数据里的墙、地板、家具被换上「赛博朋克」皮，窗户保留真实画面');
  await pause(1800);
  let s = await snap();
  check('enters an immersive-ar session', s.session);
  check('skins walls, floor, ceiling and furniture from plane/mesh detection',
    s.kinds.wall >= 4 && s.kinds.floor >= 1 && s.kinds.ceiling >= 1 && s.kinds.furniture >= 1, JSON.stringify(s.kinds));
  check('doors/windows are cut out as passthrough holes', s.openingsAreHoles);
  check('panel opens in front of the viewer',
    s.panel.visible && Math.abs(s.panel.distance - 0.77) < 0.1 && Math.abs(s.panel.offAxis) < 5,
    `distance ${s.panel.distance.toFixed(2)} m, ${s.panel.offAxis.toFixed(1)}° off-axis`);
  check('panel reports what was detected', /平面 \d+/.test(s.panel.diag), s.panel.diag);

  // ---- 2. look around
  await say('环顾四周：皮肤贴合在真实表面上，随头部移动保持对齐');
  await drive('click', 'hide');
  await drive('look', 55, -5, 1300);
  await pause(500);
  await drive('look', -60, -8, 2000);
  await pause(500);
  await drive('look', 0, 0, 1100);
  s = await snap();
  check('panel hides on request', !s.panel.visible);
  await drive('press', 'trigger');
  s = await snap();
  check('pulling the trigger brings the hidden panel back', s.panel.visible && Math.abs(s.panel.offAxis) < 5);

  // ---- 3. switch styles with the controller ray
  for (const [id, name] of [['cabin', '林间木屋'], ['ice', '冰川洞穴'], ['castle', '中世纪城堡']]) {
    await say(`用手柄射线点选风格：${name}`);
    await drive('click', 'style', id);
    s = await snap();
    check(`trigger on the panel selects style "${id}"`, s.state.styleId === id);
    if (id === 'ice') check('the pale "ice" textures are not blank', Math.min(...Object.values(s.luma)) > 90, JSON.stringify(s.luma));
    await pause(900);
    await drive('click', 'hide');
    await drive('look', id === 'ice' ? -40 : 35, -6, 900);
    await pause(700);
    await drive('look', 0, 0, 800);
    await drive('press', 'trigger');
  }

  check('every surface kind has a relief (normal) map, textured ones visibly so',
    Object.values(s.relief).every((v) => v >= 0) && Object.values(s.relief).filter((v) => v > 10).length >= 2, JSON.stringify(s.relief));

  await say('也可以给单独的表面换风格：墙保持城堡，地板换成熔岩');
  await drive('click', 'target', 'floor');
  await drive('click', 'style', 'lava');
  s = await snap();
  check('a style picked for the floor only changes the floor',
    s.state.styleId === 'castle' && s.state.overrides.floor === 'lava'
      && s.styleKeys.floor.startsWith('lava|') && s.styleKeys.wall.startsWith('castle|'), JSON.stringify(s.styleKeys));
  await drive('click', 'hide');
  await drive('look', 0, -35, 900);
  await pause(1100);
  await drive('look', 0, 0, 700);
  await drive('press', 'trigger');
  await drive('click', 'target', 'all');
  await drive('click', 'style', 'castle');
  s = await snap();
  check('picking a style for "all" clears per-surface styles',
    Object.values(s.state.overrides).every((o) => o === null) && Object.values(s.styleKeys).every((k) => k.startsWith('castle|')), JSON.stringify(s.styleKeys));

  // ---- 4. coverage, openings
  await say('调低覆盖强度：真实房间从皮肤下面透出来');
  for (let i = 0; i < 5; i++) await drive('click', 'opacity', -0.1, 180);
  s = await snap();
  check('"−" lowers coverage', Math.abs(s.state.opacity - 0.4) < 1e-6, `opacity ${s.state.opacity}`);
  await pause(1300);
  for (let i = 0; i < 5; i++) await drive('click', 'opacity', 0.1, 180);
  s = await snap();
  check('"+" restores coverage', Math.abs(s.state.opacity - 0.9) < 1e-6, `opacity ${s.state.opacity}`);

  await say('门窗可以选择保留真实画面，或一起覆盖');
  await drive('click', 'openings');
  await pause(900);
  s = await snap();
  check('openings toggle covers doors/windows', s.state.keepOpenings === false && !s.openingsAreHoles);
  await drive('click', 'openings');
  s = await snap();
  check('openings toggle restores the holes', s.state.keepOpenings === true && s.openingsAreHoles);
  await pause(500);

  await say('换皮范围：让地板保持真实，地上的东西不会被皮盖住');
  await drive('click', 'surface', 'floor');
  s = await snap();
  check('the floor switch leaves the floor real and everything else skinned',
    s.state.surfaces.floor === false && !s.shown.floor && s.shown.wall && s.shown.ceiling && s.shown.furniture, JSON.stringify(s.shown));
  await pause(700);
  await drive('click', 'hide');
  await drive('look', 0, -35, 900);
  await pause(900);
  await drive('look', 0, 0, 700);
  await drive('press', 'trigger');
  await drive('click', 'surface', 'wall');
  s = await snap();
  check('switching walls off also releases their doors and windows', !s.shown.wall && !s.shown.opening && s.shown.furniture);
  await pause(700);
  await drive('click', 'surface', 'wall');
  await drive('click', 'surface', 'floor');
  s = await snap();
  check('switching them back on restores the full skin', Object.values(s.shown).every(Boolean), JSON.stringify(s.shown));

  // ---- 5. mark the room by hand
  const before = s.kinds;
  await say('手动标定：皮肤隐藏，用射线指向墙角处的地面逐个标点');
  await drive('click', 'manual');
  s = await snap();
  check('manual marking starts and reveals the real room', s.manual.phase === 'corners' && !s.skinVisible && !s.panel.visible);
  await pause(700);
  const corners = [[-1.3, -1.6], [1.3, -1.6], [1.3, 1.2], [-1.3, 1.2]];
  const yawTo = (x, z) => (Math.atan2(-x, -z) * 180) / Math.PI;
  for (const [x, z] of corners) {
    await drive('look', yawTo(x, z), -28, 800);
    await drive('aimAndPull', x, 0, z);
  }
  s = await snap();
  check('each trigger pull adds a corner', s.manual.corners === 4);
  await say('指回第一个点闭合轮廓，再指向墙顶确定高度');
  await drive('look', yawTo(...corners[0]), -28, 900);
  await drive('aimAndPull', corners[0][0] + 0.1, 0, corners[0][1] + 0.1);
  s = await snap();
  check('aiming near the first corner closes the outline', s.manual.phase === 'height' && s.manual.corners === 4);
  await drive('look', 0, 12, 900);
  await drive('aimXYZ', 0, 1.9, -1.6, 500); // sweep up the wall: the wireframe follows
  await drive('aimAndPull', 0, 2.5, -1.6, 900);
  s = await snap();
  check('aiming at the wall top sets the height and builds the room',
    s.manual.phase === 'idle' && s.manual.surfaces === 6 && Math.abs(s.manual.height - 2.5) < 0.05,
    `height ${s.manual.height.toFixed(2)} m, ${s.manual.surfaces} surfaces`);
  check('the hand-marked room replaces the detected one',
    s.skinVisible && s.kinds.wall === 4 && s.kinds.floor === 1 && s.kinds.ceiling === 1 && !s.kinds.furniture, JSON.stringify(s.kinds));
  await say('标定完成：生成地板、四面墙和天花板');
  await drive('look', 0, 0, 600);
  await drive('click', 'hide');
  await drive('look', 60, 0, 1200);
  await drive('look', -50, 0, 1600);
  await drive('look', 0, 0, 900);
  await drive('press', 'trigger');
  await say('清除标定，回到系统房间数据');
  await drive('click', 'manual');
  await pause(900);
  s = await snap();
  check('clearing the marking returns to the detected room', s.manual.surfaces === 0 && s.kinds.furniture === before.furniture, JSON.stringify(s.kinds));

  // ---- 6. typing a prompt in the headset
  // The emulator's sessions report isSystemKeyboardSupported = false, so the app
  // must not offer the button. Then force the flag on to exercise the entry flow
  // itself; the real keyboard overlay can only be checked on a headset.
  check('hides prompt entry when the session reports no system keyboard', !s.panel.buttons.includes('keyboard:'));
  await page.evaluate(() => Object.defineProperty(window.__sim.getSession(), 'isSystemKeyboardSupported', { get: () => true }));
  await drive('click', 'reroll'); // any state change redraws the panel
  s = await snap();
  check('offers prompt entry once the session reports a system keyboard', s.panel.buttons.includes('keyboard:'));
  await say('（强制开启键盘支持）点「输入提示词」输入自定义风格');
  await drive('click', 'keyboard');
  s = await snap();
  check('the prompt button focuses the text field', s.focused === 'prompt');
  await page.keyboard.type('underwater coral reef', { delay: RECORD ? 40 : 0 });
  await page.evaluate(() => document.getElementById('prompt').blur());
  await pause(1200);
  s = await snap();
  check('the typed prompt becomes the active custom style',
    s.state.styleId === 'custom' && s.state.prompt === 'underwater coral reef', `${s.state.styleId}: ${s.state.prompt}`);

  await say('也可以直接说出想要的风格');
  check('offers voice input when the computer has a speech backend', s.panel.buttons.includes('voice:'));
  await drive('click', 'voice');
  await page.waitForFunction(() => window.__sim.panel.model.voice?.startsWith('正在听'), null, { timeout: 5000 });
  await pause(1500);
  await drive('click', 'voice'); // second press ends the clip
  await page.waitForFunction((p) => window.__sim.getState().prompt === p, SPOKEN, { timeout: 10_000 });
  s = await snap();
  check('a spoken prompt is transcribed on the computer and becomes the custom style',
    s.state.styleId === 'custom' && s.state.prompt === SPOKEN && whisper.calls.length === 1 && whisper.calls[0].size > 1000,
    `${s.state.prompt} · ${whisper.calls[0]?.type} ${whisper.calls[0]?.size} bytes`);
  await pause(1200);

  await say('用过的自定义风格会留在面板上，点一下就能换回来');
  check('recent prompts are offered on the panel with style previews',
    s.panel.buttons.includes('prompt:underwater coral reef') && s.panel.swatches >= 10, `${s.panel.swatches} tiles with previews`);
  await drive('click', 'prompt', 'underwater coral reef');
  s = await snap();
  check('picking a recent prompt brings that style back without typing', s.state.styleId === 'custom' && s.state.prompt === 'underwater coral reef');
  check('the panel shows the headset frame rate', /\d+ fps/.test(s.panel.diag), s.panel.diag);
  await pause(1200);
  // ---- 7. bare hands: pinch instead of trigger
  await say('放下手柄，徒手操作：手指捏合等同于扳机');
  await drive('useInput', 'hand');
  s = await snap();
  check('switching to hand tracking reports hands as input sources',
    s.inputs.length === 2 && s.inputs.every((i) => i.endsWith('hand')), s.inputs.join(', '));
  await drive('click', 'style', 'jungle');
  s = await snap();
  check('a pinch on the panel selects a style', s.state.styleId === 'jungle');
  await pause(900);
  await drive('click', 'hide');
  s = await snap();
  check('a pinch on "hide" hides the panel', !s.panel.visible);
  await drive('look', 40, -5, 1100);
  await drive('look', -35, -5, 1500);
  await drive('look', 0, 0, 800);
  await drive('press', 'trigger');
  s = await snap();
  check('a pinch brings the hidden panel back (hands have no grip button)', s.panel.visible && Math.abs(s.panel.offAxis) < 5);
  await say('徒手也能手动标定房间');
  await drive('click', 'manual');
  const tri = [[-1.2, -1.5], [1.2, -1.5], [0, 1.2]];
  for (const [x, z] of tri) {
    await drive('look', yawTo(x, z), -28, 700);
    await drive('aimAndPull', x, 0, z);
  }
  await drive('look', yawTo(...tri[0]), -28, 800);
  await drive('aimAndPull', tri[0][0], 0, tri[0][1]);
  await drive('look', 0, 12, 800);
  await drive('aimAndPull', 0, 2.3, -1.5, 800);
  s = await snap();
  check('pinches alone can mark a room',
    s.manual.phase === 'idle' && s.manual.surfaces === 5 && Math.abs(s.manual.height - 2.3) < 0.05,
    `height ${s.manual.height.toFixed(2)} m, ${s.manual.surfaces} surfaces`);
  await drive('look', 0, 0, 600);
  await pause(900);
  await drive('click', 'manual'); // clear it again
  await drive('click', 'hide');
  await pause(500);

  // ---- 8. the marked room survives leaving and re-entering AR
  const leave = async () => {
    await page.evaluate(() => window.__sim.getSession().end());
    await page.waitForFunction(() => !window.__sim.getSession(), null, { timeout: 5000 });
  };
  const enter = async () => {
    await page.evaluate(() => document.getElementById('enter').click());
    await page.waitForFunction(() => window.__sim.getSession() && window.__sim.panel.mesh.visible, null, { timeout: 10_000 });
    await drive('frames', 20);
  };
  await drive('useInput', 'controller');
  await drive('press', 'trigger'); // bring the panel back
  await say('标定的房间会保存：退出再进入 AR，不用重新标');
  await drive('click', 'manual');
  for (const [x, z] of corners) {
    await drive('look', yawTo(x, z), -28, 600);
    await drive('aimAndPull', x, 0, z, 450);
  }
  await drive('look', yawTo(...corners[0]), -28, 600);
  await drive('aimAndPull', corners[0][0], 0, corners[0][1], 450);
  await drive('look', 0, 12, 600);
  await drive('aimAndPull', 0, 2.4, -1.6, 600);
  await drive('look', 0, 0, 500);
  await drive('frames', 20); // anchor creation and its persistent handle are asynchronous
  s = await snap();
  check('a finished marking is saved with a persistent anchor', s.manual.surfaces === 6 && s.roomSaved && s.roomAnchored);
  await leave();
  s = await snap();
  check('ending the session hides the panel and drops the in-memory room', !s.panel.visible && s.manual.surfaces === 0 && s.roomSaved);
  await enter();
  s = await snap();
  check('re-entering AR restores the marked room from its anchor',
    s.manual.surfaces === 6 && s.roomAnchored && Math.abs(s.manual.height - 2.4) < 0.05 && s.kinds.wall === 4 && !s.kinds.furniture,
    `${JSON.stringify(s.kinds)}, height ${s.manual.height.toFixed(2)} m`);
  await pause(1200);
  await drive('click', 'manual'); // "clear marking"
  s = await snap();
  check('clearing the marking also forgets the saved room', s.manual.surfaces === 0 && !s.roomSaved && !s.roomAnchored && s.kinds.furniture > 0);
  await leave();
  await enter();
  s = await snap();
  check('a cleared room does not come back next session', s.manual.surfaces === 0 && s.kinds.furniture > 0);
  await pause(600);

  // ---- 9. leave
  await leave();
  s = await snap();
  check('the app is back to the 2D page', !s.session && !s.panel.visible);
  check('no uncaught page errors', pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300));
} catch (err) {
  check('scenario ran to completion', false, err.message.split('\n')[0]);
  await page.screenshot({ path: path.join(tmp, 'failure.png') }).catch(() => {});
  console.log(`  screenshot: ${path.join(tmp, 'failure.png')}`);
}

const endedAt = Date.now();
await context.close(); // finalises the video file
await browser.close();
server.kill();
whisper.server.close();

if (RECORD && enteredAt && results.every((r) => r.ok)) {
  const raw = await page.video().path();
  const from = ((enteredAt - recordingStart) / 1000 - 0.3).toFixed(2);
  const length = ((endedAt - enteredAt) / 1000 + 0.3).toFixed(2);
  const docs = path.join(ROOT, 'docs');
  fs.mkdirSync(docs, { recursive: true });
  const ff = (...args) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args]);
  ff('-ss', from, '-t', length, '-i', raw, '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '26',
    '-movflags', '+faststart', path.join(docs, 'demo.mp4'));
  // GitHub READMEs only autoplay images, so also make a sped-up GIF.
  ff('-i', path.join(docs, 'demo.mp4'), '-filter_complex',
    '[0:v]setpts=PTS/2,fps=6,scale=480:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=64[p];[b][p]paletteuse=dither=bayer:bayer_scale=4',
    path.join(docs, 'demo.gif'));
  for (const f of ['demo.mp4', 'demo.gif']) {
    console.log(`recorded docs/${f}  (${(fs.statSync(path.join(docs, f)).size / 1e6).toFixed(1)} MB)`);
  }
}
if (!results.some((r) => !r.ok)) fs.rmSync(tmp, { recursive: true, force: true });

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
