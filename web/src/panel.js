// In-headset control panel: a canvas-textured quad you point at with a controller.
// (WebXR on Quest has no DOM overlay, so the UI has to live in the 3D scene.)

import * as THREE from 'three';

const W = 1024, H = 1000;
const FONT = '"Noto Sans CJK SC", "PingFang SC", system-ui, sans-serif';

const keyOf = (b) => (b && !b.passive ? `${b.action}:${b.arg}` : null);

export class Panel {
  /** @param {(action: string, arg?: any) => void} onAction */
  constructor(onAction) {
    this.onAction = onAction;
    this.canvas = document.createElement('canvas');
    this.canvas.width = W;
    this.canvas.height = H;
    this.ctx = this.canvas.getContext('2d');
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(0.56, 0.56 * H / W),
      new THREE.MeshBasicMaterial({ map: this.texture, transparent: true }),
    );
    this.mesh.renderOrder = 100;
    this.buttons = [];
    this.hoverKey = null;
    this.model = { choices: [], shown: null, state: {}, target: 'all', voice: null, status: '', canScan: false, canType: false, hasManualRoom: false, diag: '' };
  }

  set(model) {
    Object.assign(this.model, model);
    this.draw();
  }

  /** Put the panel in front of the viewer, slightly below eye level, facing them. */
  placeInFrontOf(camera) {
    const pos = new THREE.Vector3(), dir = new THREE.Vector3();
    camera.getWorldPosition(pos);
    camera.getWorldDirection(dir);
    dir.y = 0;
    if (dir.lengthSq() < 1e-6) dir.set(0, 0, -1);
    dir.normalize();
    this.mesh.position.copy(pos).addScaledVector(dir, 0.75).add(new THREE.Vector3(0, -0.18, 0));
    this.mesh.lookAt(pos.x, this.mesh.position.y + 0.25, pos.z);
    this.mesh.visible = true;
  }

  #layout() {
    const { choices, shown, state, target, canScan, canType, hasManualRoom } = this.model;
    const buttons = [];
    const cols = 5, gap = 12, bw = (W - 40 - gap * (cols - 1)) / cols, bh = 104;
    const items = choices.map((c) => ({ ...c, active: c.ref === shown }));
    // The headset's system keyboard, where the browser supports it inside a session.
    if (canType) items.push({ name: '输入提示词…', action: 'keyboard' });
    if (this.model.voice) items.push({ name: this.model.voice, action: 'voice' }); // label shows listening state
    items.slice(0, 15).forEach((c, i) => {
      buttons.push({
        x: 20 + (i % cols) * (bw + gap), y: 96 + Math.floor(i / cols) * (bh + gap), w: bw, h: bh,
        label: c.name, accent: c.accent, swatch: c.swatch, active: c.active, action: c.action, arg: c.arg ?? c.ref,
      });
    });
    const pct = (v) => `${Math.round((v ?? 1) * 100)}%`;
    const h = 108;
    const on = state.surfaces ?? {};
    const KINDS = [['wall', '墙面'], ['floor', '地板'], ['ceiling', '天花板'], ['furniture', '家具']];
    const rows = [
      [H - 516, [
        { w: 190, label: '风格用于', passive: true },
        { w: 130, label: '全部', action: 'target', arg: 'all', active: target === 'all' },
        ...KINDS.map(([kind, label]) => ({
          // a dot marks kinds that have their own style
          w: 150, label: state.overrides?.[kind] ? `${label}•` : label, action: 'target', arg: kind, active: target === kind })),
      ]],
      [H - 396, [
        { w: 190, label: '换皮范围', passive: true },
        ...KINDS.map(([kind, label]) => (
          { w: 180, label, action: 'surface', arg: kind, active: on[kind] !== false })),
      ]],
      [H - 276, [
        { w: 100, label: '−', action: 'opacity', arg: -0.1 },
        { w: 230, label: `覆盖 ${pct(state.opacity)}`, passive: true },
        { w: 100, label: '+', action: 'opacity', arg: 0.1 },
        { w: 40, label: '', passive: true },
        { w: 100, label: '−', action: 'brightness', arg: -0.1 },
        { w: 230, label: `亮度 ${pct(state.brightness)}`, passive: true },
        { w: 100, label: '+', action: 'brightness', arg: 0.1 },
      ]],
      [H - 156, [
        { w: 220, label: state.keepOpenings ? '门窗：保留' : '门窗：覆盖', action: 'openings' },
        { w: 170, label: '换一版', action: 'reroll' },
        { w: 190, label: hasManualRoom ? '清除标定' : '手动标定', action: 'manual' },
        ...(canScan ? [{ w: 190, label: '扫描房间', action: 'scan' }] : []),
        { w: 150, label: '收起', action: 'hide' },
      ]],
    ];
    for (const [y, row] of rows) {
      let x = 20;
      for (const b of row) {
        buttons.push({ ...b, x, y, h });
        x += b.w + 9;
      }
    }
    return buttons;
  }

  draw() {
    const { ctx } = this;
    this.buttons = this.#layout();
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = 'rgba(14,16,24,0.92)';
    ctx.beginPath(); ctx.roundRect(0, 0, W, H, 36); ctx.fill();

    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#fff';
    ctx.font = `600 40px ${FONT}`;
    ctx.fillText('现实换皮', 28, 50);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#9aa3b8';
    ctx.font = `26px ${FONT}`;
    ctx.fillText(this.model.status, W - 28, 52, W - 260);

    ctx.textAlign = 'center';
    for (const b of this.buttons) {
      const hovered = this.hoverKey === keyOf(b);
      ctx.beginPath(); ctx.roundRect(b.x, b.y, b.w, b.h, 18);
      if (b.swatch) {
        // A preview of the style, darkened so the label stays readable.
        ctx.save();
        ctx.clip();
        ctx.drawImage(b.swatch, b.x, b.y - (b.w - b.h) / 2, b.w, b.w);
        ctx.fillStyle = hovered ? 'rgba(14,16,24,0.25)' : 'rgba(14,16,24,0.5)';
        ctx.fillRect(b.x, b.y, b.w, b.h);
        ctx.restore();
        if (b.active) {
          ctx.lineWidth = 7;
          ctx.strokeStyle = '#4d86ff';
          ctx.beginPath(); ctx.roundRect(b.x + 3.5, b.y + 3.5, b.w - 7, b.h - 7, 15); ctx.stroke();
        }
      } else {
        ctx.fillStyle = b.passive ? 'rgba(0,0,0,0)' : b.active ? '#2f6bff' : hovered ? '#3a4158' : '#232838';
        ctx.fill();
      }
      if (b.accent) {
        ctx.fillStyle = b.accent;
        ctx.beginPath(); ctx.roundRect(b.x + 14, b.y + b.h - 18, b.w - 28, 6, 3); ctx.fill();
      }
      ctx.fillStyle = '#fff';
      ctx.shadowColor = b.swatch ? 'rgba(0,0,0,0.8)' : 'transparent';
      ctx.shadowBlur = b.swatch ? 6 : 0;
      ctx.font = `${b.label.length === 1 ? 52 : b.swatch ? 28 : 30}px ${FONT}`;
      ctx.fillText(b.label, b.x + b.w / 2, b.y + b.h / 2 - (b.accent ? 6 : 0), b.w - 20);
    }
    ctx.shadowBlur = 0;
    ctx.textAlign = 'left';
    ctx.fillStyle = '#6f7890';
    ctx.font = `20px ${FONT}`;
    ctx.fillText('扳机或手指捏合：选择     面板收起后，再按一次即可呼出', 28, H - 14);
    ctx.textAlign = 'right';
    ctx.fillText(this.model.diag, W - 28, H - 14, 420); // what the headset detected
    this.texture.needsUpdate = true;
  }

  #buttonAt(uv) {
    const x = uv.x * W, y = (1 - uv.y) * H;
    return this.buttons.find((b) => !b.passive && x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) ?? null;
  }

  /** Feed the nearest ray hit on the panel (or null) each frame, for hover feedback. */
  pointer(uv) {
    const key = keyOf(uv ? this.#buttonAt(uv) : null);
    if (key === this.hoverKey) return;
    this.hoverKey = key;
    this.draw();
  }

  click(uv) {
    const hit = this.#buttonAt(uv);
    if (hit) this.onAction(hit.action, hit.arg);
  }
}
