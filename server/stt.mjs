// Speech-to-text for spoken style prompts. The headset records a short clip and
// posts it to the server, which forwards it to one of:
//   whisper — a local whisper.cpp server (POST {WHISPER_URL}/inference), free and offline
//   api     — any OpenAI-compatible transcription API (POST {STT_API_URL}/audio/transcriptions)
// Config: WHISPER_URL, STT_API_URL (defaults to IMAGE_API_URL), STT_API_MODEL,
//         STT_LANGUAGE (e.g. zh; default: let the model detect), and the API key
//         shared with image generation (IMAGE_API_KEY / OPENAI_API_KEY).
// A local whisper server wins when both are configured.

const env = process.env;
export const config = {
  whisper: env.WHISPER_URL?.replace(/\/+$/, ''),
  api: {
    key: env.IMAGE_API_KEY || env.OPENAI_API_KEY,
    url: (env.STT_API_URL || env.IMAGE_API_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
    model: env.STT_API_MODEL || 'whisper-1',
  },
  language: env.STT_LANGUAGE || '',
};

/** Which transcription route is configured: 'whisper', 'api' or null. */
export function backend() {
  if (config.whisper) return 'whisper';
  if (config.api.key) return 'api';
  return null;
}

const EXT = { 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav' };

/** Turn a transcript into a usable prompt: one line, no trailing sentence punctuation. */
export function cleanTranscript(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().replace(/[。．.！!？?，,、\s]+$/u, '').slice(0, 300);
}

/**
 * @param {Buffer} audio
 * @param {string} mime  e.g. "audio/webm;codecs=opus"
 * @returns {Promise<string>} the transcript
 */
export async function transcribe(audio, mime) {
  const type = mime.split(';')[0].trim().toLowerCase();
  const form = new FormData();
  form.append('file', new Blob([audio], { type }), `speech.${EXT[type] ?? 'webm'}`);
  form.append('response_format', 'json');
  if (config.language) form.append('language', config.language);

  const kind = backend();
  let res;
  if (kind === 'whisper') {
    // whisper.cpp's server needs --convert (ffmpeg) to accept browser audio formats.
    form.append('temperature', '0');
    res = await fetch(`${config.whisper}/inference`, { method: 'POST', body: form, signal: AbortSignal.timeout(60_000) });
  } else if (kind === 'api') {
    form.append('model', config.api.model);
    res = await fetch(`${config.api.url}/audio/transcriptions`, {
      method: 'POST', body: form, headers: { authorization: `Bearer ${config.api.key}` }, signal: AbortSignal.timeout(60_000),
    });
  } else {
    throw Object.assign(new Error('no speech-to-text backend configured'), { status: 503 });
  }
  if (!res.ok) {
    // Never echo the response body: some APIs repeat the request headers in errors.
    throw Object.assign(new Error(`${kind} transcription failed: HTTP ${res.status}`), { status: 502 });
  }
  const data = await res.json();
  return cleanTranscript(data.text);
}
