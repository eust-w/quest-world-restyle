// Manual room marking: a fallback (and override) for the system's room data.
// 1. Aim at the floor where it meets each wall corner and select, going round the
//    room; aim back at the first point to close the loop.
// 2. Aim at the line where a wall meets the ceiling and select to set the height.
// The floor is y = 0 in 'local-floor' space, so a ray alone pins down each corner.

import * as THREE from 'three';

const MAX_CORNERS = 48;
const CLOSE_RADIUS = 0.35; // metres: aiming this near the first corner closes the loop
const DEFAULT_HEIGHT = 2.6;
let roomVersion = 0;

/** Floor outline (points with x/z) + height -> surfaces in the same shape xrSurfaces() returns. */
export function roomSurfaces(corners, height) {
  const polygon = corners.map((c) => ({ x: c.x, z: c.z }));
  const m = new THREE.Matrix4();
  const out = [
    { label: 'floor', matrix: m.identity().toArray(), polygon },
    { label: 'ceiling', matrix: m.identity().setPosition(0, height, 0).toArray(), polygon },
  ];
  corners.forEach((a, i) => {
    const b = corners[(i + 1) % corners.length];
    const len = Math.hypot(b.x - a.x, b.z - a.z);
    if (len < 0.05) return;
    const ux = (b.x - a.x) / len, uz = (b.z - a.z) / len;
    // Local X runs along the wall, local Z points up (so textures stay upright),
    // and local Y — the plane normal — is horizontal.
    m.makeBasis(new THREE.Vector3(ux, 0, uz), new THREE.Vector3(uz, 0, -ux), new THREE.Vector3(0, 1, 0))
      .setPosition((a.x + b.x) / 2, height / 2, (a.z + b.z) / 2);
    const w = len / 2, h = height / 2;
    out.push({
      label: 'wall', matrix: m.toArray(),
      polygon: [{ x: -w, z: -h }, { x: w, z: -h }, { x: w, z: h }, { x: -w, z: h }],
    });
  });
  roomVersion++;
  return out.map((s, i) => ({ ...s, id: `manual-${i}`, version: roomVersion }));
}

export class ManualRoom {
  /** @param {(event: 'done' | 'cancelled' | 'cleared') => void} onChange */
  constructor(onChange = () => {}) {
    this.onChange = onChange;
    this.phase = 'idle'; // idle | corners | height
    this.corners = [];
    this.height = DEFAULT_HEIGHT;
    this.room = null;
    this.aim = null;

    this.group = new THREE.Group();
    this.group.visible = false;
    const overlay = { depthTest: false, transparent: true };
    this.lines = new THREE.LineSegments(
      new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(MAX_CORNERS * 6 * 3), 3)),
      new THREE.LineBasicMaterial({ color: 0x00e5ff, ...overlay }),
    );
    this.lines.frustumCulled = false;
    this.lines.renderOrder = 90;
    this.reticle = new THREE.Mesh(
      new THREE.RingGeometry(0.035, 0.06, 24).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0x00e5ff, side: THREE.DoubleSide, ...overlay }),
    );
    this.reticle.renderOrder = 91;

    this.hintCanvas = document.createElement('canvas');
    this.hintCanvas.width = 1024;
    this.hintCanvas.height = 160;
    this.hintTexture = new THREE.CanvasTexture(this.hintCanvas);
    this.hintTexture.colorSpace = THREE.SRGBColorSpace;
    this.hint = new THREE.Mesh(
      new THREE.PlaneGeometry(0.6, 0.6 * 160 / 1024),
      new THREE.MeshBasicMaterial({ map: this.hintTexture, ...overlay }),
    );
    this.hint.renderOrder = 92;
    this.hintText = null;
    this.group.add(this.lines, this.reticle, this.hint);
  }

  get active() {
    return this.phase !== 'idle';
  }

  start() {
    this.phase = 'corners';
    this.corners = [];
    this.room = null;
    this.aim = null;
    this.group.visible = true;
  }

  cancel() {
    this.phase = 'idle';
    this.group.visible = false;
    this.onChange('cancelled');
  }

  clear() {
    this.room = null;
    this.onChange('cleared');
  }

  /** Adopt a previously saved outline ([[x, z], ...]) without marking again. */
  load(outline, height) {
    this.corners = outline.map(([x, z]) => new THREE.Vector3(x, 0, z));
    this.height = height;
    this.room = roomSurfaces(this.corners, height);
    this.phase = 'idle';
    this.group.visible = false;
  }

  /** What a ray is pointing at in the current phase, or null. */
  #aimOf(ray) {
    const { origin: o, direction: d } = ray;
    if (this.phase === 'corners') {
      if (d.y > -0.05) return null; // not pointing down at the floor
      const t = -o.y / d.y;
      if (t <= 0 || t > 20) return null;
      const point = new THREE.Vector3(o.x + d.x * t, 0, o.z + d.z * t);
      const closing = this.corners.length >= 3 && point.distanceTo(this.corners[0]) < CLOSE_RADIUS;
      return { point: closing ? this.corners[0].clone() : point, closing };
    }
    // Height: nearest wall (a vertical plane through an outline edge) hit by the ray.
    let best = null;
    this.corners.forEach((a, i) => {
      const b = this.corners[(i + 1) % this.corners.length];
      const ex = b.x - a.x, ez = b.z - a.z;
      const denom = d.x * ez - d.z * ex;
      if (Math.abs(denom) < 1e-6) return; // ray parallel to this wall
      const t = ((a.x - o.x) * ez - (a.z - o.z) * ex) / denom; // along the ray
      const s = ((a.x - o.x) * d.z - (a.z - o.z) * d.x) / denom; // along the edge, 0..1
      if (t > 0 && s >= 0 && s <= 1 && (!best || t < best.t)) best = { t };
    });
    if (!best) return null;
    const point = new THREE.Vector3().copy(o).addScaledVector(d, best.t);
    return { point, height: Math.min(5, Math.max(1.8, point.y)) };
  }

  /** Per frame while active. `rays`: THREE.Ray per controller / hand; the first that aims wins. */
  update(camera, rays) {
    if (!this.active) return;
    this.aim = rays.map((r) => this.#aimOf(r)).find(Boolean) ?? null;

    this.reticle.visible = Boolean(this.aim);
    if (this.aim) {
      this.reticle.position.copy(this.aim.point);
      this.reticle.material.color.set(this.aim.closing ? 0x4dff88 : 0x00e5ff);
    }

    const pos = this.lines.geometry.attributes.position;
    let n = 0;
    const seg = (a, ay, b, by) => {
      pos.setXYZ(n++, a.x, ay, a.z);
      pos.setXYZ(n++, b.x, by, b.z);
    };
    const c = this.corners;
    if (this.phase === 'corners') {
      for (let i = 0; i + 1 < c.length; i++) seg(c[i], 0, c[i + 1], 0);
      if (c.length && this.aim) seg(c.at(-1), 0, this.aim.point, 0); // rubber band to the reticle
    } else {
      const h = this.aim?.height ?? this.height; // live preview of the wall tops
      c.forEach((a, i) => {
        const b = c[(i + 1) % c.length];
        seg(a, 0, b, 0);
        seg(a, h, b, h);
        seg(a, 0, a, h);
      });
    }
    this.lines.geometry.setDrawRange(0, n);
    pos.needsUpdate = true;

    this.#setHint(this.phase === 'height'
      ? '② 抬手指向墙和天花板的交线，按扳机确定高度'
      : c.length >= 3
        ? `已标 ${c.length} 个点 · 继续标，或指回第一个点闭合`
        : `① 指向墙角处的地面按扳机标点，绕房间一圈（已标 ${c.length} 个）`);
    // Head-locked: keep the instructions in view while the user turns around.
    const head = new THREE.Vector3(), fwd = new THREE.Vector3();
    camera.getWorldPosition(head);
    camera.getWorldDirection(fwd);
    this.hint.position.copy(head).addScaledVector(fwd, 0.9).add(new THREE.Vector3(0, -0.22, 0));
    this.hint.lookAt(head);
  }

  /** A trigger pull / pinch along `ray`. */
  select(ray) {
    const aim = this.#aimOf(ray);
    if (!aim) return;
    if (this.phase === 'corners') {
      if (aim.closing) this.phase = 'height';
      else if (this.corners.length < MAX_CORNERS) this.corners.push(aim.point);
      return;
    }
    this.height = aim.height;
    this.room = roomSurfaces(this.corners, this.height);
    this.phase = 'idle';
    this.group.visible = false;
    this.onChange('done');
  }

  #setHint(text) {
    if (text === this.hintText) return;
    this.hintText = text;
    const ctx = this.hintCanvas.getContext('2d');
    const { width: w, height: h } = this.hintCanvas;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = 'rgba(14,16,24,0.88)';
    ctx.beginPath(); ctx.roundRect(0, 0, w, h, 30); ctx.fill();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#fff';
    ctx.font = '36px "Noto Sans CJK SC", "PingFang SC", system-ui, sans-serif';
    ctx.fillText(text, w / 2, 62, w - 40);
    ctx.fillStyle = '#8a93ab';
    ctx.font = '24px "Noto Sans CJK SC", "PingFang SC", system-ui, sans-serif';
    ctx.fillText('手柄侧握键：取消', w / 2, 122);
    this.hintTexture.needsUpdate = true;
  }
}
