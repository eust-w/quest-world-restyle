// Tileable procedural placeholder textures (Canvas 2D). Shown instantly while
// Stable Diffusion works, and used on their own when no SD backend is reachable.

const SIZE = 512;

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashString(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
const css = (c) => `rgb(${c[0]},${c[1]},${c[2]})`;

/** Wrapping value noise in [0,1], `cells` lattice cells per tile, 3 octaves. */
function noiseField(rand, cells) {
  const octaves = [cells, cells * 2, cells * 4].map((n) => ({
    n, v: Float32Array.from({ length: n * n }, rand),
  }));
  return (u, v) => {
    let sum = 0, amp = 0.57;
    for (const { n, v: grid } of octaves) {
      const x = u * n, y = v * n;
      const x0 = Math.floor(x), y0 = Math.floor(y);
      const fx = x - x0, fy = y - y0;
      const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
      const at = (i, j) => grid[(((j % n) + n) % n) * n + (((i % n) + n) % n)];
      const top = at(x0, y0) + (at(x0 + 1, y0) - at(x0, y0)) * sx;
      const bot = at(x0, y0 + 1) + (at(x0 + 1, y0 + 1) - at(x0, y0 + 1)) * sx;
      sum += (top + (bot - top) * sy) * amp;
      amp /= 2;
    }
    return sum;
  };
}

function blotch(ctx, rand, c1, c2, cells = 4) {
  const noise = noiseField(rand, cells);
  const img = ctx.createImageData(SIZE, SIZE);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const c = mix(c1, c2, noise(x / SIZE, y / SIZE));
      const i = (y * SIZE + x) * 4;
      img.data[i] = c[0]; img.data[i + 1] = c[1]; img.data[i + 2] = c[2]; img.data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
}

const PATTERNS = {
  // Patterns are called with (ctx, rand, c1, c2, accent); blotch's own 5th
  // parameter is the noise cell count, so the accent must not reach it.
  blotch: (ctx, rand, c1, c2) => blotch(ctx, rand, c1, c2),

  neon(ctx, rand, base, glow) {
    blotch(ctx, rand, base, mix(base, glow, 0.12), 6);
    ctx.lineCap = 'round';
    ctx.shadowColor = css(glow);
    const line = (x1, y1, x2, y2, w, alpha) => {
      ctx.globalAlpha = alpha; ctx.lineWidth = w; ctx.shadowBlur = w * 5;
      ctx.strokeStyle = css(mix(glow, [255, 255, 255], 0.35));
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
    };
    for (let p = 64; p < SIZE; p += 128) { // panel seams, kept off the tile edge
      line(p, 0, p, SIZE, 3, 0.9);
      line(0, p, SIZE, p, 3, 0.9);
    }
    for (let i = 0; i < 14; i++) { // circuit traces on a 32 px lattice
      const x = 96 + Math.floor(rand() * 10) * 32, y = 96 + Math.floor(rand() * 10) * 32;
      const len = (1 + Math.floor(rand() * 3)) * 32;
      if (rand() < 0.5) line(x, y, Math.min(x + len, SIZE - 80), y, 2, 0.6);
      else line(x, y, x, Math.min(y + len, SIZE - 80), 2, 0.6);
    }
    ctx.globalAlpha = 1; ctx.shadowBlur = 0;
  },

  brick(ctx, rand, c1, c2) {
    const bw = 128, bh = 64, gap = 5;
    ctx.fillStyle = css(mix(c2, [0, 0, 0], 0.55));
    ctx.fillRect(0, 0, SIZE, SIZE);
    for (let row = 0; row < SIZE / bh; row++) {
      const shift = row % 2 ? bw / 2 : 0;
      for (let col = 0; col < SIZE / bw; col++) {
        ctx.fillStyle = css(mix(c1, c2, rand()));
        for (const wrap of [0, -SIZE]) { // shifted rows wrap around the tile edge
          ctx.fillRect(col * bw + shift + wrap + gap / 2, row * bh + gap / 2, bw - gap, bh - gap);
        }
      }
    }
  },

  plank(ctx, rand, c1, c2) {
    const pw = 64;
    for (let col = 0; col < SIZE / pw; col++) {
      const tone = mix(c1, c2, rand());
      ctx.fillStyle = css(tone);
      ctx.fillRect(col * pw, 0, pw, SIZE);
      ctx.strokeStyle = css(mix(tone, [0, 0, 0], 0.25));
      ctx.lineWidth = 1;
      for (let g = 0; g < 6; g++) { // full-height grain lines stay tileable
        const x = col * pw + 6 + rand() * (pw - 12);
        ctx.globalAlpha = 0.25 + rand() * 0.4;
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, SIZE); ctx.stroke();
      }
      ctx.globalAlpha = 1;
      ctx.fillStyle = css(mix(c2, [0, 0, 0], 0.6));
      ctx.fillRect(col * pw, 0, 3, SIZE); // gap between planks
      ctx.fillRect(col * pw, 40 + rand() * (SIZE - 80), pw, 3); // butt joint
    }
  },

  pixel(ctx, rand, c1, c2, accent) {
    const cell = 32;
    for (let y = 0; y < SIZE; y += cell) {
      for (let x = 0; x < SIZE; x += cell) {
        const r = rand();
        ctx.fillStyle = css(r > 0.95 ? accent : mix(c1, c2, Math.round(r * 3) / 3));
        ctx.fillRect(x, y, cell, cell);
      }
    }
  },
};

/** Fallback look for a free-text prompt: colours derived from the prompt itself. */
export function customSurfaces(prompt) {
  const hue = hashString(prompt) % 360;
  const hsl = (h, s, l) => {
    const a = s * Math.min(l, 1 - l);
    const f = (n) => {
      const k = (n + h / 30) % 12;
      return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))).toString(16).padStart(2, '0');
    };
    return `#${f(0)}${f(8)}${f(4)}`;
  };
  return {
    wall: ['blotch', hsl(hue, 0.45, 0.55), hsl(hue + 30, 0.5, 0.35)],
    floor: ['blotch', hsl(hue + 180, 0.3, 0.3), hsl(hue + 200, 0.35, 0.18)],
    ceiling: ['blotch', hsl(hue + 20, 0.3, 0.2), hsl(hue, 0.4, 0.4)],
    furniture: ['blotch', hsl(hue + 60, 0.5, 0.6), hsl(hue + 90, 0.5, 0.4)],
  };
}

/** @returns {HTMLCanvasElement} a seamless 512² canvas for one surface kind. */
export function makeProcedural(surfaces, kind, accent = '#ffffff', seed = 1) {
  const [pattern, c1, c2] = surfaces[kind];
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SIZE;
  const ctx = canvas.getContext('2d');
  PATTERNS[pattern](ctx, rng(hashString(kind + pattern) + seed), rgb(c1), rgb(c2), rgb(accent));
  return canvas;
}
