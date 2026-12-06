// Spoken style prompts. Two routes, picked at start():
//   server  — record a short clip and POST it to /api/transcribe (local whisper or
//             a cloud API, configured on the computer). Preferred: it works in the
//             headset and the audio only goes where the user configured.
//   browser — the browser's own SpeechRecognition, where it exists.
// One press starts listening; it stops by itself after a pause in speech, after
// MAX_MS, or on a second press.

const MAX_MS = 12_000;
const QUIET_MS = 1_300; // silence after speech that ends the clip
const SPEECH_RMS = 0.04; // louder than this counts as speech

const Recognition = globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition;

function pickMime() {
  if (typeof MediaRecorder === 'undefined') return null;
  return ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'].find((t) => MediaRecorder.isTypeSupported(t)) ?? '';
}

export class Voice {
  /**
   * @param {{ onText: (text: string) => void, onChange: (voice: Voice) => void }} handlers
   */
  constructor({ onText, onChange }) {
    this.onText = onText;
    this.onChange = onChange;
    this.server = false; // set from /api/info: is a speech backend configured?
    this.phase = 'idle'; // idle | listening | transcribing
    this.note = ''; // last outcome, for the UI
    this.stopNow = null;
  }

  get available() {
    return (this.server && pickMime() !== null && Boolean(navigator.mediaDevices?.getUserMedia)) || Boolean(Recognition);
  }

  #set(phase, note = this.note) {
    this.phase = phase;
    this.note = note;
    this.onChange(this);
  }

  /** Start listening, or finish early if already listening. */
  toggle() {
    if (this.phase === 'listening') return this.stopNow?.();
    if (this.phase !== 'idle') return;
    (this.server ? this.#record() : this.#recognize()).catch((err) => this.#set('idle', `语音出错：${err.message}`));
  }

  async #record() {
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (err) {
      throw new Error(err.name === 'NotAllowedError' ? '没有麦克风权限' : err.message);
    }
    const mime = pickMime();
    const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : {});
    const chunks = [];
    recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    const stopped = new Promise((resolve) => { recorder.onstop = resolve; });

    // Watch the level so a pause after speaking ends the clip without a second press.
    const audio = new AudioContext();
    const analyser = audio.createAnalyser();
    analyser.fftSize = 1024;
    audio.createMediaStreamSource(stream).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const started = performance.now();
    let heard = false, lastLoud = started;
    const timer = setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      const rms = Math.sqrt(samples.reduce((sum, v) => sum + v * v, 0) / samples.length);
      const now = performance.now();
      if (rms > SPEECH_RMS) {
        heard = true;
        lastLoud = now;
      }
      if (now - started > MAX_MS || (heard && now - lastLoud > QUIET_MS)) this.stopNow();
    }, 100);
    this.stopNow = () => recorder.state === 'recording' && recorder.stop();

    recorder.start();
    this.#set('listening', '');
    await stopped;
    clearInterval(timer);
    this.stopNow = null;
    stream.getTracks().forEach((t) => t.stop()); // release the mic (and its indicator)
    audio.close();

    this.#set('transcribing');
    const blob = new Blob(chunks, { type: recorder.mimeType || mime || 'audio/webm' });
    const res = await fetch('/api/transcribe', { method: 'POST', headers: { 'content-type': blob.type }, body: blob });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    this.#finish(data.text);
  }

  async #recognize() {
    if (!Recognition) throw new Error('这个浏览器不支持语音识别');
    const rec = new Recognition();
    rec.lang = navigator.language || 'zh-CN';
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    const text = await new Promise((resolve, reject) => {
      let result = '';
      rec.onresult = (e) => { result = e.results[0]?.[0]?.transcript ?? ''; };
      rec.onerror = (e) => reject(new Error(e.error === 'not-allowed' ? '没有麦克风权限' : e.error));
      rec.onend = () => resolve(result);
      this.stopNow = () => rec.stop();
      rec.start();
      this.#set('listening', '');
    });
    this.stopNow = null;
    this.#finish(text.trim().replace(/[。.!！?？]+$/u, ''));
  }

  #finish(text) {
    if (!text) return this.#set('idle', '没听清，再试一次');
    this.#set('idle', `听到：${text}`);
    this.onText(text);
  }
}
