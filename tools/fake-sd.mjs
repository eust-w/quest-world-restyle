// Stand-ins for the two Stable Diffusion HTTP APIs, used by the tests and for
// trying the AI-texture path without a real model:  node tools/fake-sd.mjs
import http from 'node:http';
import zlib from 'node:zlib';

/** A striped RGBA PNG whose colour depends on the prompt, so swaps are visible. */
export function fakePng(prompt, size = 64) {
  let h = 0;
  for (const ch of prompt) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * (size * 4 + 1) + 1 + x * 4;
      const band = ((x + y) >> 3) % 2 ? 1 : 0.55;
      raw[i] = (h & 255) * band; raw[i + 1] = ((h >> 8) & 255) * band; raw[i + 2] = ((h >> 16) & 255) * band; raw[i + 3] = 255;
    }
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4), crc = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function body(req) {
  let raw = '';
  for await (const c of req) raw += c;
  return JSON.parse(raw || '{}');
}

function serve(port, routes) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const json = (data) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    const handled = await routes(req, url, json, res, calls);
    if (handled === false) res.writeHead(404).end();
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () =>
    resolve({ server, calls, url: `http://127.0.0.1:${server.address().port}` })));
}

export const startFakeA1111 = (port = 0) => serve(port, async (req, url, json, _res, calls) => {
  if (url.pathname === '/sdapi/v1/options') return json({});
  if (url.pathname === '/sdapi/v1/txt2img' && req.method === 'POST') {
    const b = await body(req);
    calls.push(b);
    return json({ images: [fakePng(b.prompt).toString('base64')] });
  }
  return false;
});

export const startFakeComfy = (port = 0) => {
  const jobs = new Map();
  return serve(port, async (req, url, json, res, calls) => {
    if (url.pathname === '/system_stats') return json({});
    if (url.pathname === '/object_info/CheckpointLoaderSimple') {
      return json({ CheckpointLoaderSimple: { input: { required: { ckpt_name: [['fake.safetensors']] } } } });
    }
    if (url.pathname === '/prompt' && req.method === 'POST') {
      const b = await body(req);
      calls.push(b);
      const id = `job${jobs.size}`;
      jobs.set(id, b.prompt['6'].inputs.text);
      return json({ prompt_id: id });
    }
    if (url.pathname.startsWith('/history/')) {
      const id = url.pathname.split('/').pop();
      return json({ [id]: { status: { status_str: 'success' }, outputs: { 9: { images: [{ filename: id, subfolder: '', type: 'output' }] } } } });
    }
    if (url.pathname === '/view') {
      return res.writeHead(200, { 'content-type': 'image/png' }).end(fakePng(jobs.get(url.searchParams.get('filename'))));
    }
    return false;
  });
};

export const startFakeImagesApi = (port = 0) => serve(port, async (req, url, json, res, calls) => {
  if (url.pathname === '/v1/images/generations' && req.method === 'POST') {
    const b = await body(req);
    calls.push({ ...b, authorization: req.headers.authorization });
    if (req.headers.authorization !== 'Bearer test-key') return res.writeHead(401).end('bad key');
    return json({ data: [{ b64_json: fakePng(b.prompt).toString('base64') }] });
  }
  return false;
});

/** Parse a multipart request the way a real transcription server would. */
async function form(req) {
  return new Request('http://x', { method: 'POST', headers: req.headers, body: req, duplex: 'half' }).formData();
}

/** Stand-in for a whisper.cpp server: "hears" the uploaded bytes as text, or always `reply`. */
export const startFakeWhisper = (port = 0, reply = null) => serve(port, async (req, url, json, _res, calls) => {
  if (url.pathname === '/inference' && req.method === 'POST') {
    const f = await form(req);
    const file = f.get('file');
    calls.push({ name: file.name, type: file.type, size: file.size, language: f.get('language') });
    return json({ text: reply ?? ` ${new TextDecoder().decode(await file.arrayBuffer()).trim()}。\n` });
  }
  return false;
});

/** Stand-in for an OpenAI-compatible /audio/transcriptions endpoint. */
export const startFakeSpeechApi = (port = 0) => serve(port, async (req, url, json, res, calls) => {
  if (url.pathname === '/v1/audio/transcriptions' && req.method === 'POST') {
    const f = await form(req);
    const file = f.get('file');
    calls.push({ model: f.get('model'), name: file.name, authorization: req.headers.authorization });
    if (req.headers.authorization !== 'Bearer test-key') return res.writeHead(401).end('bad key test-key');
    return json({ text: new TextDecoder().decode(await file.arrayBuffer()).trim() });
  }
  return false;
});

if (import.meta.main) {
  const { url } = await startFakeA1111(7860);
  console.log(`Fake A1111 listening on ${url}`);
}
