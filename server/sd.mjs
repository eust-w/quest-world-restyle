// Texture generation backends. Each returns { png: Buffer, tileable: boolean }
// (`png` may hold JPEG/WebP bytes from the cloud API; the server sniffs the type).
//   a1111   — AUTOMATIC1111 / Forge / SD.Next  (default http://127.0.0.1:7860, start with --api)
//   comfyui — ComfyUI                           (default http://127.0.0.1:8188)
//   api     — any OpenAI-compatible images API  (POST {IMAGE_API_URL}/images/generations)
// Config: SD_URL, SD_BACKEND (a1111|comfyui|api), SD_MODEL, SD_STEPS, SD_SIZE, SD_CFG,
//         IMAGE_API_KEY, IMAGE_API_URL, IMAGE_API_MODEL, IMAGE_API_SIZE.
// With no SD_BACKEND set, a local backend wins; the API is used when only a key is present.

const env = process.env;
export const config = {
  url: env.SD_URL?.replace(/\/+$/, ''),
  backend: env.SD_BACKEND,
  model: env.SD_MODEL,
  steps: Number(env.SD_STEPS ?? 20),
  size: Number(env.SD_SIZE ?? 512),
  cfg: Number(env.SD_CFG ?? 7),
  api: {
    key: env.IMAGE_API_KEY || env.OPENAI_API_KEY,
    url: (env.IMAGE_API_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
    model: env.IMAGE_API_MODEL || 'gpt-image-1',
    size: env.IMAGE_API_SIZE || '1024x1024',
  },
};

const DEFAULT_URLS = { a1111: 'http://127.0.0.1:7860', comfyui: 'http://127.0.0.1:8188' };
const PROBES = { a1111: '/sdapi/v1/options', comfyui: '/system_stats' };

async function ok(url, timeoutMs = 1500) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return r.ok;
  } catch {
    return false;
  }
}

let cached = { at: 0, value: null };

/** Find a reachable backend. Returns { kind, url } or null. Cached for 10 s. */
export async function detect(force = false) {
  if (!force && Date.now() - cached.at < 10_000) return cached.value;
  const kinds = config.backend ? [config.backend] : ['a1111', 'comfyui', 'api'];
  let value = null;
  for (const kind of kinds) {
    if (kind === 'api') {
      // Not probed (a probe could cost money): available whenever a key is configured.
      if (config.api.key) value = { kind, url: config.api.url };
      continue;
    }
    if (!PROBES[kind]) throw new Error(`Unknown SD_BACKEND "${kind}" (use a1111, comfyui or api)`);
    const url = config.url ?? DEFAULT_URLS[kind];
    if (await ok(url + PROBES[kind])) {
      value = { kind, url };
      break;
    }
  }
  cached = { at: Date.now(), value };
  return value;
}

async function json(url, init) {
  const r = await fetch(url, init);
  if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return r.json();
}

const post = (url, body) =>
  json(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function a1111({ url }, { prompt, negative, seed }) {
  const body = {
    prompt, negative_prompt: negative, seed,
    steps: config.steps, cfg_scale: config.cfg,
    width: config.size, height: config.size,
    tiling: true, // native seamless tiling
  };
  if (config.model) body.override_settings = { sd_model_checkpoint: config.model };
  const out = await post(`${url}/sdapi/v1/txt2img`, body);
  if (!out.images?.[0]) throw new Error('A1111 returned no image');
  return { png: Buffer.from(out.images[0], 'base64'), tileable: true };
}

async function comfyCheckpoint(url) {
  if (config.model) return config.model;
  const info = await json(`${url}/object_info/CheckpointLoaderSimple`);
  const spec = info.CheckpointLoaderSimple?.input?.required?.ckpt_name;
  // Either [[names...]] or ["COMBO", { options: [names...] }] depending on version.
  const names = Array.isArray(spec?.[0]) ? spec[0] : spec?.[1]?.options;
  if (!names?.length) throw new Error('ComfyUI has no checkpoints installed (or set SD_MODEL)');
  return names[0];
}

async function comfyui({ url }, { prompt, negative, seed }) {
  const ckpt = await comfyCheckpoint(url);
  const workflow = {
    4: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: ckpt } },
    5: { class_type: 'EmptyLatentImage', inputs: { width: config.size, height: config.size, batch_size: 1 } },
    6: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['4', 1] } },
    7: { class_type: 'CLIPTextEncode', inputs: { text: negative, clip: ['4', 1] } },
    3: {
      class_type: 'KSampler',
      inputs: {
        seed, steps: config.steps, cfg: config.cfg, sampler_name: 'euler', scheduler: 'normal', denoise: 1,
        model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0],
      },
    },
    8: { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
    9: { class_type: 'SaveImage', inputs: { filename_prefix: 'quest-restyle', images: ['8', 0] } },
  };
  const { prompt_id: id } = await post(`${url}/prompt`, { prompt: workflow });
  if (!id) throw new Error('ComfyUI did not accept the workflow');

  const deadline = Date.now() + 10 * 60_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    const entry = (await json(`${url}/history/${id}`))[id];
    if (!entry) continue;
    if (entry.status?.status_str === 'error') throw new Error('ComfyUI workflow failed');
    const img = Object.values(entry.outputs ?? {}).flatMap((o) => o.images ?? [])[0];
    if (!img) continue;
    const q = new URLSearchParams({ filename: img.filename, subfolder: img.subfolder ?? '', type: img.type ?? 'output' });
    const r = await fetch(`${url}/view?${q}`);
    if (!r.ok) throw new Error(`ComfyUI /view -> HTTP ${r.status}`);
    // Core ComfyUI has no seamless-tiling node; the client mirrors the texture instead.
    return { png: Buffer.from(await r.arrayBuffer()), tileable: false };
  }
  throw new Error('ComfyUI generation timed out');
}

async function api({ url }, { prompt, negative }) {
  const { key, model, size } = config.api;
  const out = await json(`${url}/images/generations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    // No negative-prompt field in this API, so it is folded into the prompt.
    body: JSON.stringify({ model, prompt: `${prompt}. Avoid: ${negative}.`, size, n: 1 }),
    signal: AbortSignal.timeout(180_000),
  });
  const item = out.data?.[0];
  let png;
  if (item?.b64_json) png = Buffer.from(item.b64_json, 'base64');
  else if (item?.url) {
    const r = await fetch(item.url, { signal: AbortSignal.timeout(60_000) });
    if (!r.ok) throw new Error(`image download -> HTTP ${r.status}`);
    png = Buffer.from(await r.arrayBuffer());
  } else throw new Error('image API returned no image');
  return { png, tileable: false }; // the client mirrors the texture to hide seams
}

const ADAPTERS = { a1111, comfyui, api };

export function generate(backend, request) {
  return ADAPTERS[backend.kind](backend, request);
}
