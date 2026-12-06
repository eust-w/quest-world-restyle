// quest-world-restyle server: static WebXR client + texture API + shared state.
//   http://localhost:8080   desktop preview / remote control
//   https://<lan-ip>:8443   open this in the Quest browser (WebXR needs HTTPS)

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import * as sd from './sd.mjs';
import * as stt from './stt.mjs';
import { STYLES, SURFACE_KINDS, NEGATIVE_PROMPT, buildPrompt } from './styles.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const WEB = path.join(ROOT, 'web');
// URL prefix under /vendor/ -> package in node_modules (the iwer ones are dev-only, for ?emulate).
const VENDORS = { three: 'three', iwer: 'iwer', 'iwer-sem': '@iwer/sem' };
const CACHE = process.env.CACHE_DIR ?? path.join(ROOT, '.cache', 'textures');
const CERT = path.join(ROOT, '.cert');
const HTTP_PORT = Number(process.env.PORT ?? 8080);
const HTTPS_PORT = Number(process.env.HTTPS_PORT ?? 8443);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml',
};

// ---------------------------------------------------------------- shared state
// One style for everyone connected, so a desktop browser can drive the headset.
const DEFAULT_STATE = {
  styleId: STYLES[0].id, prompt: '', opacity: 0.9, brightness: 1, keepOpenings: true, variant: 0,
  surfaces: Object.fromEntries(SURFACE_KINDS.map((kind) => [kind, true])), // which kinds are skinned
  // Per-kind style: a preset id or "prompt:<text>"; null = follow styleId.
  overrides: Object.fromEntries(SURFACE_KINDS.map((kind) => [kind, null])),
  recent: [], // recently used custom prompts, newest first (easier than typing again in the headset)
};
const MAX_RECENT = 6;
const STATE_FILE = path.join(CACHE, 'state.json');
const listeners = new Set();

/** Apply the valid parts of an untrusted patch; everything else is ignored. */
function merge(base, patch) {
  const next = { ...base, surfaces: { ...base.surfaces }, overrides: { ...DEFAULT_STATE.overrides, ...base.overrides } };
  const isStyle = (id) => typeof id === 'string' && (id === 'custom' || STYLES.some((s) => s.id === id));
  if (isStyle(patch.styleId)) next.styleId = patch.styleId;
  const cleanPrompt = (p) => (typeof p === 'string' ? p.replace(/\s+/g, ' ').trim().slice(0, 300) : '');
  /** A valid override, normalised; undefined when invalid. */
  const override = (o) => {
    if (o === null) return null;
    if (typeof o !== 'string') return undefined;
    if (o === 'custom') return cleanPrompt(patch.prompt ?? next.prompt) ? `prompt:${cleanPrompt(patch.prompt ?? next.prompt)}` : null; // legacy form
    if (o.startsWith('prompt:')) return cleanPrompt(o.slice(7)) ? `prompt:${cleanPrompt(o.slice(7))}` : null;
    return STYLES.some((s) => s.id === o) ? o : undefined;
  };
  if (typeof patch.prompt === 'string') next.prompt = cleanPrompt(patch.prompt);
  if (Number.isFinite(patch.opacity)) next.opacity = Math.min(1, Math.max(0.1, patch.opacity));
  if (Number.isFinite(patch.brightness)) next.brightness = Math.min(1.5, Math.max(0.3, patch.brightness));
  if (typeof patch.keepOpenings === 'boolean') next.keepOpenings = patch.keepOpenings;
  if (Number.isInteger(patch.variant)) next.variant = Math.max(0, patch.variant);
  for (const kind of SURFACE_KINDS) {
    if (typeof patch.surfaces?.[kind] === 'boolean') next.surfaces[kind] = patch.surfaces[kind];
    const o = override(patch.overrides?.[kind]);
    if (o !== undefined) next.overrides[kind] = o;
    // Files saved before prompt overrides existed may still hold 'custom'.
    if (next.overrides[kind] === 'custom') next.overrides[kind] = override('custom');
  }
  if (next.styleId === 'custom' && !next.prompt.trim()) next.styleId = base.styleId === 'custom' ? STYLES[0].id : base.styleId;
  for (const kind of SURFACE_KINDS) {
    const o = next.overrides[kind];
    const same = o === next.styleId || (next.styleId === 'custom' && o === `prompt:${next.prompt.trim()}`);
    if (same) next.overrides[kind] = null; // nothing to override
  }

  // Remember custom prompts as they come into use.
  let recent = Array.isArray(patch.recent) ? patch.recent : (base.recent ?? []); // replaceable, e.g. [] clears
  recent = recent.map(cleanPrompt).filter(Boolean);
  const used = [
    ...SURFACE_KINDS.filter((kind) => next.overrides[kind]?.startsWith('prompt:') && next.overrides[kind] !== base.overrides?.[kind])
      .map((kind) => next.overrides[kind].slice(7)),
    ...(next.styleId === 'custom' && (next.prompt !== base.prompt || base.styleId !== 'custom') ? [next.prompt] : []),
  ].map(cleanPrompt).filter(Boolean);
  for (const p of used) recent = [p, ...recent.filter((r) => r.toLowerCase() !== p.toLowerCase())];
  next.recent = recent.slice(0, MAX_RECENT);
  return next;
}

// Settings survive a restart (the file goes through the same validation as a patch).
function loadState() {
  try {
    return merge(DEFAULT_STATE, JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')));
  } catch {
    return DEFAULT_STATE;
  }
}
let state = { ...loadState(), rev: 0 };

function setState(patch) {
  state = { ...merge(state, patch), rev: state.rev + 1 };
  const msg = `data: ${JSON.stringify(state)}\n\n`;
  for (const res of listeners) res.write(msg);
  const { rev, ...saved } = state;
  fsp.mkdir(CACHE, { recursive: true })
    .then(() => fsp.writeFile(STATE_FILE, JSON.stringify(saved)))
    .catch((err) => console.warn(`could not save settings: ${err.message}`));
}

// ------------------------------------------------------------------- textures
let queue = Promise.resolve(); // SD handles one job at a time

// The cloud API costs money per image and this server is reachable by everything
// on the LAN, so paid generations are capped. Cache hits and local SD are free.
/** A sliding one-hour budget: take() returns false once `max` uses are spent. */
function hourlyBudget(max) {
  const spent = [];
  return {
    max,
    take() {
      const cutoff = Date.now() - 3_600_000;
      while (spent.length && spent[0] < cutoff) spent.shift();
      if (spent.length >= max) return false;
      spent.push(Date.now());
      return true;
    },
  };
}
const imageBudget = hourlyBudget(Number(process.env.IMAGE_API_MAX_PER_HOUR ?? 80));
const speechBudget = hourlyBudget(Number(process.env.STT_API_MAX_PER_HOUR ?? 60));
const inflight = new Map();

async function texture(query) {
  const surface = query.get('surface');
  if (!SURFACE_KINDS.includes(surface)) return { status: 400, error: 'bad surface' };
  const preset = STYLES.find((s) => s.id === query.get('style'));
  const stylePrompt = preset?.prompt ?? query.get('prompt')?.trim().slice(0, 300);
  if (!stylePrompt) return { status: 400, error: 'need style or prompt' };
  const variant = Number.parseInt(query.get('variant') ?? '0', 10) || 0;

  const prompt = buildPrompt(stylePrompt, surface);
  const key = crypto.createHash('sha1').update(`${prompt}|${variant}|${sd.config.size}|${sd.config.backend ?? ''}`).digest('hex');
  const file = path.join(CACHE, `${key}.png`);
  const meta = path.join(CACHE, `${key}.json`);

  try {
    const [png, info] = await Promise.all([fsp.readFile(file), fsp.readFile(meta, 'utf8')]);
    return { status: 200, png, tileable: JSON.parse(info).tileable };
  } catch { /* not cached */ }

  const backend = await sd.detect();
  if (!backend) return { status: 503, error: 'no image backend reachable' };
  if (backend.kind === 'api' && !inflight.has(key) && !imageBudget.take()) {
    return { status: 429, error: `cloud generation limit reached (${imageBudget.max} images per hour)` };
  }

  if (!inflight.has(key)) {
    const seed = Number.parseInt(key.slice(0, 8), 16); // deterministic per prompt+variant
    const job = (queue = queue.catch(() => {}).then(async () => {
      console.log(`[sd:${backend.kind}] ${prompt}`);
      const out = await sd.generate(backend, { prompt, negative: NEGATIVE_PROMPT, seed });
      await fsp.mkdir(CACHE, { recursive: true });
      await fsp.writeFile(file, out.png);
      await fsp.writeFile(meta, JSON.stringify({ prompt, backend: backend.kind, tileable: out.tileable }));
      return out;
    }));
    inflight.set(key, job);
    job.catch(() => {}).finally(() => inflight.delete(key));
  }
  try {
    const out = await inflight.get(key);
    return { status: 200, ...out };
  } catch (err) {
    console.error(`[sd] ${err.message}`);
    return { status: 502, error: err.message };
  }
}

function imageMime(buf) {
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  return 'image/png';
}

// ----------------------------------------------------------------------- http
/** This machine's Bonjour name (e.g. my-mac.local): a URL that survives IP changes. */
function localName() {
  try {
    if (process.platform === 'darwin') {
      return `${execFileSync('scutil', ['--get', 'LocalHostName'], { encoding: 'utf8' }).trim()}.local`;
    }
  } catch { /* fall through */ }
  const host = os.hostname();
  return host.endsWith('.local') ? host : null;
}
const LOCAL_NAME = localName();

function questUrls() {
  const hosts = [...lanAddresses(), ...(LOCAL_NAME ? [LOCAL_NAME] : [])];
  return hosts.map((host) => `https://${host}:${HTTPS_PORT}`);
}

function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat()
    .filter((a) => a && a.family === 'IPv4' && !a.internal).map((a) => a.address);
}

function send(res, status, body, headers = {}) {
  const isJson = !Buffer.isBuffer(body) && typeof body !== 'string';
  res.writeHead(status, {
    'content-type': isJson ? 'application/json' : 'text/plain; charset=utf-8',
    'cache-control': 'no-store', ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 10_000) throw new Error('body too large');
  }
  return JSON.parse(raw || '{}');
}

const MAX_AUDIO = 4_000_000; // ~4 min of opus; the client stops recording long before

async function readBytes(req, max) {
  if (Number(req.headers['content-length']) > max) throw Object.assign(new Error('audio too large'), { status: 413 });
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw Object.assign(new Error('audio too large'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function speech(req) {
  const mime = String(req.headers['content-type'] ?? '');
  if (!mime.startsWith('audio/')) return { status: 415, error: 'expected an audio/* body' };
  if (!stt.backend()) return { status: 503, error: 'no speech-to-text backend configured' };
  const audio = await readBytes(req, MAX_AUDIO);
  if (audio.length < 100) return { status: 400, error: 'empty recording' };
  if (stt.backend() === 'api' && !speechBudget.take()) {
    return { status: 429, error: `cloud transcription limit reached (${speechBudget.max} per hour)` };
  }
  try {
    const text = await stt.transcribe(audio, mime);
    console.log(`[stt:${stt.backend()}] ${text}`);
    return { status: 200, text };
  } catch (err) {
    console.error(`[stt] ${err.message}`);
    return { status: err.status ?? 502, error: err.message };
  }
}

async function api(req, res, url) {
  const route = `${req.method} ${url.pathname}`;
  if (route === 'GET /api/info') {
    const backend = await sd.detect();
    return send(res, 200, {
      styles: STYLES, state, backend: backend?.kind ?? null, speech: stt.backend(),
      questUrls: questUrls(),
    });
  }
  if (route === 'POST /api/state') {
    setState(await readJson(req));
    return send(res, 200, state);
  }
  if (route === 'POST /api/log') {
    // Diagnostics from the headset, which has no visible console of its own.
    const msg = String((await readJson(req)).msg ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 2000);
    if (msg) console.log(`[client ${req.socket.remoteAddress}] ${msg}`);
    return send(res, 200, {});
  }
  if (route === 'GET /api/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify(state)}\n\n`);
    listeners.add(res);
    req.on('close', () => listeners.delete(res));
    return;
  }
  if (route === 'POST /api/transcribe') {
    const out = await speech(req);
    return send(res, out.status, out.status === 200 ? { text: out.text } : { error: out.error });
  }
  if (route === 'GET /api/texture') {
    const out = await texture(url.searchParams);
    if (out.status !== 200) return send(res, out.status, { error: out.error });
    return send(res, 200, out.png, { 'content-type': imageMime(out.png), 'x-tileable': out.tileable ? '1' : '0' });
  }
  send(res, 404, { error: 'not found' });
}

async function serveStatic(res, pathname) {
  let base = WEB;
  let rel = decodeURIComponent(pathname);
  const vendor = /^\/vendor\/([^/]+)(\/.*)$/.exec(rel);
  if (vendor) {
    if (!Object.hasOwn(VENDORS, vendor[1])) return send(res, 404, 'not found');
    base = path.join(ROOT, 'node_modules', VENDORS[vendor[1]]);
    rel = vendor[2];
  }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.join(base, rel);
  if (!file.startsWith(base + path.sep)) return send(res, 403, 'forbidden');
  try {
    const data = await fsp.readFile(file);
    send(res, 200, data, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream' });
  } catch {
    send(res, 404, 'not found');
  }
}

/**
 * Why an API request should be refused, or null. The API changes shared state and
 * can spend money, and browsers will happily send requests to a LAN server from
 * any web page, so only our own pages may call it:
 *  - Sec-Fetch-Site rejects requests initiated by other sites (<img>, fetch, forms);
 *  - the Host allow-list defeats DNS rebinding, where a hostile domain is pointed
 *    at this machine so that its pages count as "same-origin".
 * Non-browser clients (curl, tests) send neither header and are let through.
 */
function refusal(req) {
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return 'cross-site request';
  const host = (req.headers.host ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  const allowed = ['localhost', '127.0.0.1', '::1', os.hostname(), LOCAL_NAME, ...lanAddresses()];
  if (!allowed.some((name) => name && name.toLowerCase() === host)) return `unexpected Host "${host}"`;
  return null;
}

async function handler(req, res) {
  try {
    const url = new URL(req.url, 'http://x');
    const refused = url.pathname.startsWith('/api/') && refusal(req);
    if (refused) return send(res, 403, { error: refused });
    if (url.pathname.startsWith('/api/')) await api(req, res, url);
    else if (req.method === 'GET') await serveStatic(res, url.pathname);
    else send(res, 405, 'method not allowed');
  } catch (err) {
    if (!res.headersSent) send(res, err.status ?? 400, { error: err.message });
    else res.end();
  }
}

// WebXR requires a secure context, and the Quest reaches us over the LAN, so we
// serve HTTPS with a self-signed certificate (accept the warning once on the headset).
function ensureCert() {
  const key = path.join(CERT, 'key.pem');
  const cert = path.join(CERT, 'cert.pem');
  const names = ['DNS:localhost', 'IP:127.0.0.1', ...lanAddresses().map((ip) => `IP:${ip}`)];
  if (LOCAL_NAME) names.push(`DNS:${LOCAL_NAME}`);
  // Generated once and then kept: the headset remembers its "proceed anyway"
  // choice per certificate, so a stable certificate plus the stable .local name
  // means accepting the warning a single time, even when the LAN IP changes.
  const stamp = path.join(CERT, 'v2');
  if (!(fs.existsSync(key) && fs.existsSync(cert) && fs.existsSync(stamp))) {
    fs.mkdirSync(CERT, { recursive: true });
    const cnf = path.join(CERT, 'openssl.cnf');
    fs.writeFileSync(cnf, [
      '[req]', 'distinguished_name=dn', 'x509_extensions=v3', 'prompt=no',
      '[dn]', 'CN=quest-world-restyle',
      '[v3]', `subjectAltName=${names.join(',')}`,
    ].join('\n'));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '365',
      '-keyout', key, '-out', cert, '-config', cnf], { stdio: 'ignore' });
    fs.writeFileSync(stamp, '');
  }
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

http.createServer(handler).listen(HTTP_PORT, () => {
  console.log(`Desktop preview / remote control:  http://localhost:${HTTP_PORT}`);
});
try {
  https.createServer(ensureCert(), handler).listen(HTTPS_PORT, () => {
    for (const url of questUrls()) console.log(`Open in the Quest browser:         ${url}`);
  });
} catch (err) {
  console.warn(`HTTPS disabled (${err.message}). The Quest needs HTTPS; install openssl or use a tunnel.`);
}
sd.detect().then((b) => console.log(b
  ? `AI textures: ${b.kind} at ${b.url}`
  : 'AI textures: no local Stable Diffusion and no IMAGE_API_KEY — clients fall back to procedural textures.'));
