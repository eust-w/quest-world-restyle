import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeA1111, startFakeComfy, startFakeImagesApi, startFakeWhisper, startFakeSpeechApi } from '../tools/fake-sd.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
let nextPort = 18080 + (process.pid % 500) * 4;

/** Boot the real server against a given SD URL, with a throwaway texture cache. */
async function boot(t, env, attempt = 0) {
  const port = (nextPort += 2);
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'restyle-cache-'));
  const child = spawn(process.execPath, ['server/index.mjs'], {
    cwd: ROOT, stdio: 'ignore',
    env: { ...process.env, IMAGE_API_KEY: '', OPENAI_API_KEY: '', PORT: port, HTTPS_PORT: port + 1, CACHE_DIR: cache, ...env },
  });
  t.after(() => {
    child.kill();
    fs.rmSync(cache, { recursive: true, force: true });
  });
  let exited = false;
  child.on('exit', () => { exited = true; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try {
      await fetch(`${base}/api/info`);
      await new Promise((r) => setTimeout(r, 50));
      // If our server died (e.g. port taken by a leftover process) whatever answered
      // is not the code under test: try another port.
      if (exited) {
        if (attempt < 5) return boot(t, env, attempt + 1);
        throw new Error(`port ${port} is taken by another process`);
      }
      return base;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error('server did not start');
}

const isPng = (buf) => buf.subarray(1, 4).toString() === 'PNG';

test('A1111: generates a tileable texture, then serves it from cache', async (t) => {
  const fake = await startFakeA1111();
  t.after(() => fake.server.closeAllConnections() || fake.server.close());
  const base = await boot(t, { SD_URL: fake.url });

  assert.equal((await (await fetch(`${base}/api/info`)).json()).backend, 'a1111');

  const res = await fetch(`${base}/api/texture?style=cyberpunk&surface=floor`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-tileable'), '1');
  assert.ok(isPng(Buffer.from(await res.arrayBuffer())));
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].tiling, true);
  assert.match(fake.calls[0].prompt, /cyberpunk.*floor surface.*seamless/);

  await fetch(`${base}/api/texture?style=cyberpunk&surface=floor`);
  assert.equal(fake.calls.length, 1, 'second request must hit the cache');

  await fetch(`${base}/api/texture?style=cyberpunk&surface=floor&variant=1`);
  assert.equal(fake.calls.length, 2, 'a new variant must regenerate');
  assert.notEqual(fake.calls[0].seed, fake.calls[1].seed);
});

test('A1111: custom prompts and input validation', async (t) => {
  const fake = await startFakeA1111();
  t.after(() => fake.server.closeAllConnections() || fake.server.close());
  const base = await boot(t, { SD_URL: fake.url });

  const ok = await fetch(`${base}/api/texture?prompt=coral+reef&surface=wall`);
  assert.equal(ok.status, 200);
  assert.match(fake.calls[0].prompt, /^coral reef, wall surface/);
  assert.equal((await fetch(`${base}/api/texture?style=cyberpunk&surface=sky`)).status, 400);
  assert.equal((await fetch(`${base}/api/texture?surface=wall`)).status, 400);
});

test('ComfyUI: runs the workflow and marks the result non-tileable', async (t) => {
  const fake = await startFakeComfy();
  t.after(() => fake.server.closeAllConnections() || fake.server.close());
  const base = await boot(t, { SD_URL: fake.url, SD_BACKEND: 'comfyui' });

  const res = await fetch(`${base}/api/texture?style=castle&surface=wall`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-tileable'), '0');
  assert.ok(isPng(Buffer.from(await res.arrayBuffer())));
  assert.equal(fake.calls[0].prompt['4'].inputs.ckpt_name, 'fake.safetensors');
});

test('cloud API: used when only a key is configured; key errors surface as 502', async (t) => {
  const fake = await startFakeImagesApi();
  t.after(() => fake.server.closeAllConnections() || fake.server.close());
  const env = { SD_URL: 'http://127.0.0.1:9', IMAGE_API_URL: `${fake.url}/v1`, IMAGE_API_MODEL: 'some-model' };

  const base = await boot(t, { ...env, IMAGE_API_KEY: 'test-key' });
  assert.equal((await (await fetch(`${base}/api/info`)).json()).backend, 'api');
  const res = await fetch(`${base}/api/texture?style=ice&surface=wall`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-tileable'), '0');
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.ok(isPng(Buffer.from(await res.arrayBuffer())));
  assert.equal(fake.calls[0].model, 'some-model');
  assert.match(fake.calls[0].prompt, /ice cave.*wall surface.*Avoid: text/);

  const bad = await boot(t, { ...env, IMAGE_API_KEY: 'wrong' });
  const err = await fetch(`${bad}/api/texture?style=ice&surface=wall`);
  assert.equal(err.status, 502);
  assert.doesNotMatch(await err.text(), /wrong/, 'the key must not leak into errors');
});

test('cloud API: paid generations are capped per hour, cache hits stay free', async (t) => {
  const fake = await startFakeImagesApi();
  t.after(() => fake.server.closeAllConnections() || fake.server.close());
  const base = await boot(t, {
    SD_URL: 'http://127.0.0.1:9', IMAGE_API_URL: `${fake.url}/v1`, IMAGE_API_KEY: 'test-key', IMAGE_API_MAX_PER_HOUR: '2',
  });
  const get = (surface) => fetch(`${base}/api/texture?style=ice&surface=${surface}`).then((r) => r.status);
  assert.equal(await get('wall'), 200);
  assert.equal(await get('floor'), 200);
  assert.equal(await get('ceiling'), 429, 'the third paid image is refused');
  assert.equal(await get('wall'), 200, 'cached textures are still served');
  assert.equal(fake.calls.length, 2);
});

// The fake servers "hear" the uploaded bytes, so the audio here is just text.
const say = (base, words, type = 'audio/webm;codecs=opus') =>
  fetch(`${base}/api/transcribe`, { method: 'POST', headers: { 'content-type': type }, body: words.padEnd(120, ' ') });

test('speech: a local whisper server turns a recording into a clean prompt', async (t) => {
  const fake = await startFakeWhisper();
  t.after(() => fake.server.close());
  const base = await boot(t, { SD_URL: 'http://127.0.0.1:9', WHISPER_URL: fake.url, STT_LANGUAGE: 'zh' });
  assert.equal((await (await fetch(`${base}/api/info`)).json()).speech, 'whisper');

  const res = await say(base, '水下 珊瑚礁');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).text, '水下 珊瑚礁', 'trimmed, trailing 。 dropped');
  assert.deepEqual(fake.calls[0], { name: 'speech.webm', type: 'audio/webm', size: Buffer.byteLength('水下 珊瑚礁'.padEnd(120, ' ')), language: 'zh' });

  assert.equal((await say(base, 'x', 'text/plain')).status, 415);
  assert.equal((await fetch(`${base}/api/transcribe`, { method: 'POST', headers: { 'content-type': 'audio/webm' }, body: 'x' })).status, 400);
  const huge = await fetch(`${base}/api/transcribe`, { method: 'POST', headers: { 'content-type': 'audio/webm' }, body: Buffer.alloc(4_100_000) })
    .then((r) => r.status, () => 'reset');
  assert.ok(huge === 413 || huge === 'reset', `oversized uploads are refused (${huge})`);
});

test('speech: cloud API with the shared key, capped per hour, key never leaked', async (t) => {
  const fake = await startFakeSpeechApi();
  t.after(() => fake.server.close());
  const env = { SD_URL: 'http://127.0.0.1:9', IMAGE_API_URL: `${fake.url}/v1`, STT_API_MAX_PER_HOUR: '2' };
  const base = await boot(t, { ...env, IMAGE_API_KEY: 'test-key' });
  assert.equal((await (await fetch(`${base}/api/info`)).json()).speech, 'api');
  const res = await say(base, 'ice cave', 'audio/mp4');
  assert.deepEqual(await res.json(), { text: 'ice cave' });
  assert.deepEqual(fake.calls[0], { model: 'whisper-1', name: 'speech.m4a', authorization: 'Bearer test-key' });
  assert.equal((await say(base, 'two')).status, 200);
  assert.equal((await say(base, 'three')).status, 429, 'paid transcriptions are capped');

  const wrong = await boot(t, { ...env, IMAGE_API_KEY: 'wrong-key' });
  const bad = await say(wrong, 'hello');
  assert.equal(bad.status, 502);
  assert.doesNotMatch(await bad.text(), /key/i, 'the upstream error body is not echoed');

  const none = await boot(t, { SD_URL: 'http://127.0.0.1:9' });
  assert.equal((await (await fetch(`${none}/api/info`)).json()).speech, null);
  assert.equal((await say(none, 'hello')).status, 503);
});

test('API refuses cross-site requests and unexpected Host headers', async (t) => {
  const base = await boot(t, { SD_URL: 'http://127.0.0.1:9' });
  const { port } = new URL(base);
  // Raw request: fetch() will not let us set Host or Sec-Fetch-* headers.
  const status = (headers, path = '/api/info') => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers }, (res) => resolve(res.resume().statusCode)).on('error', reject);
  });
  assert.equal(await status({}), 200);
  assert.equal(await status({ 'sec-fetch-site': 'same-origin' }), 200);
  assert.equal(await status({ 'sec-fetch-site': 'none' }), 200, 'typing the URL into the address bar');
  assert.equal(await status({ 'sec-fetch-site': 'cross-site' }), 403, 'another website calling us');
  assert.equal(await status({ 'sec-fetch-site': 'same-site' }), 403);
  assert.equal(await status({ host: `evil.example:${port}` }), 403, 'DNS rebinding');
  assert.equal(await status({ host: `evil.example:${port}` }, '/'), 200, 'static pages carry nothing sensitive');
});

test('no backend: 503 so the client keeps its procedural textures', async (t) => {
  const base = await boot(t, { SD_URL: 'http://127.0.0.1:9' });
  assert.equal((await (await fetch(`${base}/api/info`)).json()).backend, null);
  assert.equal((await fetch(`${base}/api/texture?style=cyberpunk&surface=wall`)).status, 503);
});

test('shared state: validates patches and pushes them to listeners', async (t) => {
  const base = await boot(t, { SD_URL: 'http://127.0.0.1:9' });
  const post = async (patch) => (await fetch(`${base}/api/state`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch),
  })).json();

  const events = await fetch(`${base}/api/events`);
  const reader = events.body.getReader();
  t.after(() => reader.cancel());
  await reader.read(); // initial snapshot

  let s = await post({ styleId: 'ice', opacity: 5 });
  assert.equal(s.styleId, 'ice');
  assert.equal(s.opacity, 1, 'opacity is clamped');
  assert.match(new TextDecoder().decode((await reader.read()).value), /"styleId":"ice"/);

  s = await post({ brightness: 0 });
  assert.equal(s.brightness, 0.3, 'brightness is clamped');
  assert.equal((await fetch(`${base}/api/log`, { method: 'POST', body: JSON.stringify({ msg: 'hi' }) })).status, 200);

  s = await post({ surfaces: { floor: false, sky: false, wall: 'no' } });
  assert.deepEqual(s.surfaces, { wall: true, floor: false, ceiling: true, furniture: true }, 'only known kinds, only booleans');

  s = await post({ styleId: 'nope' });
  assert.equal(s.styleId, 'ice', 'unknown styles are ignored');
  s = await post({ styleId: 'custom' });
  assert.equal(s.styleId, 'ice', 'custom needs a prompt');
  s = await post({ styleId: 'custom', prompt: 'coral reef' });
  assert.equal(s.styleId, 'custom');

  s = await post({ styleId: 'ice', overrides: { wall: 'lava', floor: 'nope', sky: 'ice', ceiling: 'custom', furniture: 'prompt:  ' } });
  assert.deepEqual(s.overrides, { wall: 'lava', floor: null, ceiling: 'prompt:coral reef', furniture: null },
    'per-surface styles are validated; "custom" becomes the current prompt; empty prompts are dropped');
  s = await post({ prompt: '' });
  assert.equal(s.overrides.ceiling, 'prompt:coral reef', 'a prompt override keeps its own text');
  s = await post({ styleId: 'lava' });
  assert.equal(s.overrides.wall, null, 'an override equal to the main style is dropped');
  s = await post({ styleId: 'custom', prompt: 'coral reef' });
  assert.equal(s.overrides.ceiling, null, 'a prompt override equal to the main custom prompt is dropped');

  s = await post({ prompt: '  lava   lamp ', overrides: { floor: 'prompt:Moss' } });
  assert.deepEqual(s.recent, ['lava lamp', 'Moss', 'coral reef'], 'used prompts are remembered, newest first, tidied');
  s = await post({ prompt: 'CORAL REEF' });
  assert.deepEqual(s.recent, ['CORAL REEF', 'lava lamp', 'Moss'], 'no duplicates (case-insensitive)');
  for (let i = 0; i < 8; i++) s = await post({ prompt: `p${i}` });
  assert.equal(s.recent.length, 6, 'the list is capped');
  s = await post({ recent: [] });
  assert.deepEqual(s.recent, [], 'and can be cleared');
});

test('settings survive a server restart', async (t) => {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'restyle-state-'));
  t.after(() => fs.rmSync(cache, { recursive: true, force: true }));
  const env = { SD_URL: 'http://127.0.0.1:9', CACHE_DIR: cache };
  const post = (base, patch) => fetch(`${base}/api/state`, { method: 'POST', body: JSON.stringify(patch) });

  const first = await boot(t, env);
  await post(first, { styleId: 'custom', prompt: 'coral reef', opacity: 0.5, surfaces: { floor: false } });
  for (let i = 0; i < 40 && !fs.existsSync(path.join(cache, 'state.json')); i++) await new Promise((r) => setTimeout(r, 50));

  const { state } = await (await fetch(`${await boot(t, env)}/api/info`)).json();
  assert.equal(state.styleId, 'custom');
  assert.equal(state.prompt, 'coral reef');
  assert.equal(state.opacity, 0.5);
  assert.equal(state.surfaces.floor, false);

  fs.writeFileSync(path.join(cache, 'state.json'), '{"styleId":"<script>","opacity":99,"surfaces":7}');
  const { state: safe } = await (await fetch(`${await boot(t, env)}/api/info`)).json();
  assert.equal(safe.styleId, 'cyberpunk', 'a tampered file is validated like any patch');
  assert.equal(safe.opacity, 1);
});

test('static files cannot escape the web root', async (t) => {
  const base = await boot(t, { SD_URL: 'http://127.0.0.1:9' });
  assert.equal((await fetch(`${base}/`)).status, 200);
  assert.equal((await fetch(`${base}/vendor/three/build/three.module.js`)).status, 200);
  assert.notEqual((await fetch(`${base}/%2e%2e/package.json`)).status, 200);
  assert.notEqual((await fetch(`${base}/vendor/three/%2e%2e/%2e%2e/package.json`)).status, 200);
});
