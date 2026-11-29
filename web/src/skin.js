// The "skin": one shared material per surface kind, kept in sync with the
// detected surfaces. Styles swap textures; geometry never changes.

import * as THREE from 'three';
import { kindOf, planeGeometry, meshGeometry } from './surfaces.js';
import { makeProcedural, customSurfaces, hashString } from './procedural.js';
import { makeSeamless } from './seamless.js';

export const KINDS = ['wall', 'floor', 'ceiling', 'furniture'];
const TILE_METRES = { wall: 2, floor: 1.5, ceiling: 2, furniture: 0.8 };

/**
 * Furniture often arrives as just its top face (a table-top plane). Unless the
 * system also supplied a volume mesh for the same object, extrude that face down
 * to the floor so the whole piece is skinned. Returns the depth in metres, or 0.
 */
function extrusionDepth(m, volumes) {
  const height = Math.round(m[13] * 100) / 100; // local-floor space: y = height above the floor
  if (m[5] < 0.9 || height < 0.15) return 0; // only upward-facing faces clear of the floor
  const covered = volumes.some((v) => Math.hypot(v.matrix[12] - m[12], v.matrix[14] - m[14]) < 0.4);
  return covered ? 0 : height;
}

export class Skin {
  constructor(renderer, onStatus = () => {}) {
    this.group = new THREE.Group();
    this.onStatus = onStatus;
    this.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy());
    this.materials = Object.fromEntries(KINDS.map((kind) => [kind, new THREE.MeshLambertMaterial({
      side: THREE.DoubleSide, transparent: true, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
    })]));
    // Doors and windows: punch a hole (alpha 0) so the real world shows through.
    this.hole = new THREE.MeshBasicMaterial({
      color: 0x000000, opacity: 0, transparent: true, blending: THREE.NoBlending, side: THREE.DoubleSide,
    });
    this.keepOpenings = true;
    this.enabled = Object.fromEntries(KINDS.map((kind) => [kind, true]));
    this.opacity = 0.9;
    this.fade = 1;
    this.meshes = new Map(); // surface id -> { mesh, version, kind }
    this.generation = 0;
  }

  /** Reconcile with this frame's surfaces: add, rebuild on change, move, remove. */
  sync(surfaces) {
    const seen = new Set();
    const volumes = surfaces.filter((s) => s.vertices);
    for (const s of surfaces) {
      const kind = kindOf(s.label, s.matrix);
      if (kind === 'skip') continue;
      const depth = kind === 'furniture' && s.polygon ? extrusionDepth(s.matrix, volumes) : 0;
      seen.add(s.id);
      let entry = this.meshes.get(s.id);
      if (!entry) {
        const mesh = new THREE.Mesh();
        mesh.matrixAutoUpdate = false;
        this.group.add(mesh);
        this.meshes.set(s.id, (entry = { mesh, version: NaN, depth: 0, kind: null }));
      }
      if (entry.version !== s.version || entry.depth !== depth) {
        entry.mesh.geometry.dispose();
        entry.mesh.geometry = s.polygon ? planeGeometry(s.polygon, depth) : meshGeometry(s.vertices, s.indices);
        entry.version = s.version;
        entry.depth = depth;
      }
      if (entry.kind !== kind) {
        entry.kind = kind;
        this.#assign(entry);
      }
      entry.mesh.matrix.fromArray(s.matrix);
      entry.mesh.visible = this.#shown(entry.kind);
    }
    for (const [id, entry] of this.meshes) {
      if (seen.has(id)) continue;
      entry.mesh.geometry.dispose();
      this.group.remove(entry.mesh);
      this.meshes.delete(id);
    }
  }

  #assign(entry) {
    const opening = entry.kind === 'opening';
    entry.mesh.material = opening ? (this.keepOpenings ? this.hole : this.materials.wall) : this.materials[entry.kind];
    entry.mesh.renderOrder = opening ? 10 : 0; // holes are cut after the walls are drawn
  }

  /** Doors and windows sit in walls, so they follow the wall switch. */
  #shown(kind) {
    return this.enabled[kind === 'opening' ? 'wall' : kind];
  }

  /** Choose which kinds of surface get a skin, e.g. leave the floor real to keep obstacles visible. */
  setEnabled(enabled) {
    Object.assign(this.enabled, enabled);
    for (const entry of this.meshes.values()) entry.mesh.visible = this.#shown(entry.kind);
  }

  setKeepOpenings(keep) {
    this.keepOpenings = keep;
    for (const entry of this.meshes.values()) if (entry.kind === 'opening') this.#assign(entry);
  }

  setOpacity(opacity) {
    this.opacity = opacity;
  }

  /** Call every frame: eases the fade-in after a style change. */
  update(dt) {
    this.fade = Math.min(1, this.fade + dt * 1.5);
    for (const mat of Object.values(this.materials)) mat.opacity = this.opacity * this.fade;
  }

  #setTexture(kind, texture) {
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
    texture.repeat.setScalar(1 / TILE_METRES[kind]);
    texture.anisotropy = this.anisotropy;
    const mat = this.materials[kind];
    mat.map?.dispose();
    mat.map = texture;
    mat.needsUpdate = true;
  }

  /**
   * Apply a style: procedural textures right away, then AI textures from the
   * server replace them one surface kind at a time as Stable Diffusion finishes.
   * `style` = { id, prompt, accent?, surfaces? }.
   */
  async setStyle(style, variant = 0) {
    const generation = ++this.generation;
    const surfaces = style.surfaces ?? customSurfaces(style.prompt);
    for (const kind of KINDS) {
      const canvas = makeProcedural(surfaces, kind, style.accent, hashString(style.id) + variant);
      this.#setTexture(kind, new THREE.CanvasTexture(canvas));
    }
    this.fade = 0;

    let done = 0, failed = null;
    this.onStatus({ phase: 'generating', done, total: KINDS.length });
    await Promise.all(KINDS.map(async (kind) => {
      const q = new URLSearchParams({ surface: kind, variant });
      if (style.surfaces) q.set('style', style.id);
      else q.set('prompt', style.prompt);
      try {
        const res = await fetch(`/api/texture?${q}`);
        if (!res.ok) throw Object.assign(new Error((await res.json()).error), { status: res.status });
        const tileable = res.headers.get('x-tileable') === '1';
        const bitmap = await createImageBitmap(await res.blob(), tileable ? { imageOrientation: 'flipY' } : {});
        if (generation !== this.generation) return bitmap.close(); // a newer style won
        let texture;
        if (tileable) {
          texture = new THREE.Texture(bitmap);
          texture.flipY = false; // already flipped while decoding
          texture.needsUpdate = true;
        } else {
          texture = new THREE.CanvasTexture(makeSeamless(bitmap));
          bitmap.close();
        }
        this.#setTexture(kind, texture);
        done++;
        this.onStatus({ phase: 'generating', done, total: KINDS.length });
      } catch (err) {
        failed = err;
      }
    }));
    if (generation !== this.generation) return;
    if (!failed) this.onStatus({ phase: 'ai' });
    else if (failed.status === 503) this.onStatus({ phase: 'offline' });
    else if (failed.status === 429) this.onStatus({ phase: 'limited' });
    else this.onStatus({ phase: 'error', message: failed.message });
  }
}
