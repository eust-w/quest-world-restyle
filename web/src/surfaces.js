// Real-world surfaces -> geometry. A "surface" is either
//   plane: { id, label, version, matrix[16], polygon: [{x,z}] }   (XRPlane: polygon in local XZ, normal +Y)
//   mesh:  { id, label, version, matrix[16], vertices, indices }  (XRMesh)
// UVs are in metres so a texture's repeat alone controls its real-world tile size.

import * as THREE from 'three';

const WALL = new Set(['wall', 'wall face', 'inner wall face', 'invisible wall face']);
const OPENING = new Set(['door', 'door frame', 'window', 'window frame']);

/** Map a Meta semantic label (or, failing that, the pose) to how we skin it. */
export function kindOf(label, m) {
  const l = (label ?? '').toLowerCase();
  if (l === 'global mesh') return 'skip'; // whole-room scan mesh (Quest 3); planes already cover it
  if (l === 'floor' || l === 'ceiling') return l;
  if (WALL.has(l)) return 'wall';
  if (OPENING.has(l)) return 'opening';
  if (l) return 'furniture';
  // Unlabelled: guess from the plane normal (local +Y) and height above the floor.
  if (Math.abs(m[5]) < 0.5) return 'wall';
  if (m[13] < 0.2) return 'floor';
  return m[13] > 1.9 ? 'ceiling' : 'furniture';
}

/**
 * A flat polygon; with `depth` > 0 it is extruded that far along local -Y, so a
 * table-top plane becomes a block reaching the floor (its sides get skinned too).
 */
export function planeGeometry(polygon, depth = 0) {
  const pts = polygon.map((p) => new THREE.Vector2(p.x, p.z));
  if (pts.length > 1 && pts[0].distanceTo(pts.at(-1)) < 1e-4) pts.pop(); // XRPlane polygons are closed loops
  const positions = [], uvs = [];
  for (const tri of THREE.ShapeUtils.triangulateShape(pts, [])) {
    for (const i of tri) {
      positions.push(pts[i].x, 0, pts[i].y);
      uvs.push(pts[i].x, pts[i].y);
    }
  }
  if (depth > 0) {
    let run = 0; // distance along the perimeter, so the texture wraps around the sides
    pts.forEach((p, i) => {
      const q = pts[(i + 1) % pts.length];
      const next = run + p.distanceTo(q);
      positions.push(p.x, 0, p.y, q.x, 0, q.y, q.x, -depth, q.y, p.x, 0, p.y, q.x, -depth, q.y, p.x, -depth, p.y);
      uvs.push(run, 0, next, 0, next, -depth, run, 0, next, -depth, run, -depth);
      run = next;
    });
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.computeVertexNormals();
  return geo;
}

/** Arbitrary mesh with box-projected UVs: each triangle is mapped along its dominant axis. */
export function meshGeometry(vertices, indices) {
  const count = indices.length;
  const positions = new Float32Array(count * 3), uvs = new Float32Array(count * 2);
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), n = new THREE.Vector3();
  const tri = [a, b, c];
  for (let t = 0; t < count; t += 3) {
    tri.forEach((v, k) => v.fromArray(vertices, indices[t + k] * 3));
    n.subVectors(b, a).cross(c.clone().sub(a));
    const ax = Math.abs(n.x), ay = Math.abs(n.y), az = Math.abs(n.z);
    tri.forEach((v, k) => {
      v.toArray(positions, (t + k) * 3);
      const uv = ay >= ax && ay >= az ? [v.x, v.z] : ax >= az ? [v.z, v.y] : [v.x, v.y];
      uvs.set(uv, (t + k) * 2);
    });
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.computeVertexNormals();
  return geo;
}

/** Collect this frame's surfaces from WebXR plane / mesh detection. */
export function xrSurfaces(frame, refSpace) {
  const out = [];
  for (const plane of frame.detectedPlanes ?? []) {
    const pose = frame.getPose(plane.planeSpace, refSpace);
    if (!pose) continue;
    out.push({
      id: plane, label: plane.semanticLabel, version: plane.lastChangedTime,
      matrix: pose.transform.matrix, polygon: plane.polygon,
    });
  }
  for (const mesh of frame.detectedMeshes ?? []) {
    const pose = frame.getPose(mesh.meshSpace, refSpace);
    if (!pose) continue;
    out.push({
      id: mesh, label: mesh.semanticLabel, version: mesh.lastChangedTime,
      matrix: pose.transform.matrix, vertices: mesh.vertices, indices: mesh.indices,
    });
  }
  return out;
}

/** A fake 5 × 4 m room so everything can be previewed on a desktop browser. */
export function mockRoomSurfaces() {
  const rect = (w, h) => [{ x: -w / 2, z: -h / 2 }, { x: w / 2, z: -h / 2 }, { x: w / 2, z: h / 2 }, { x: -w / 2, z: h / 2 }];
  const m = new THREE.Matrix4(), rot = new THREE.Matrix4();
  // A vertical plane facing `yaw`, centred at (x, y, z): local +Y becomes the wall normal.
  const upright = (x, y, z, yaw) =>
    m.makeRotationY(yaw).multiply(rot.makeRotationX(Math.PI / 2)).setPosition(x, y, z).toArray();
  const flat = (x, y, z, flip = false) => m.makeRotationX(flip ? Math.PI : 0).setPosition(x, y, z).toArray();
  const H = 2.6;
  const out = [
    { label: 'floor', matrix: flat(0, 0, 0), polygon: rect(5, 4) },
    { label: 'ceiling', matrix: flat(0, H, 0, true), polygon: rect(5, 4) },
    { label: 'wall', matrix: upright(0, H / 2, -2, 0), polygon: rect(5, H) },
    { label: 'wall', matrix: upright(0, H / 2, 2, Math.PI), polygon: rect(5, H) },
    { label: 'wall', matrix: upright(-2.5, H / 2, 0, Math.PI / 2), polygon: rect(4, H) },
    { label: 'wall', matrix: upright(2.5, H / 2, 0, -Math.PI / 2), polygon: rect(4, H) },
    { label: 'door', matrix: upright(-1.5, 1.0, -1.99, 0), polygon: rect(0.9, 2.0) },
    { label: 'window', matrix: upright(2.49, 1.5, 0, -Math.PI / 2), polygon: rect(1.6, 1.1) },
    { label: 'table', matrix: flat(1.2, 0.75, -1.2), polygon: rect(1.4, 0.7) },
  ];
  const box = new THREE.BoxGeometry(1.8, 0.45, 0.85); // a couch-sized volume, delivered as a mesh
  out.push({
    label: 'couch', matrix: m.makeTranslation(-1.2, 0.225, 1.4).toArray(),
    vertices: box.attributes.position.array, indices: box.index.array,
  });
  return out.map((s, i) => ({ ...s, id: `mock-${i}`, version: 0 }));
}
