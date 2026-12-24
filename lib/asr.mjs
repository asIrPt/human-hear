// 本地 ASR 客户端：把 16k 单声道 PCM 包成 WAV，交给 AI-hear 的 ASR 服务（默认 127.0.0.1:8790）。
// 服务不可用时不影响语气分析，只提示原因，用户也可以手填转写文字。

const DEFAULT_ASR_URL = 'http://127.0.0.1:8790/transcribe';
const HEALTH_TIMEOUT_MS = 2500;
// 实际调用时 server.mjs 会按音频时长传入更合适的超时（90 秒起，每秒音频 +3 秒）；
// 这里是单独调用 transcribePcm 时的兜底值
const TRANSCRIBE_TIMEOUT_MS = 300000;

function asrUrl() {
  return (process.env.ASR_URL || DEFAULT_ASR_URL).trim();
}

function healthUrl() {
  return asrUrl().replace(/\/transcribe\/?$/, '/health');
}

/** 给 PCM16 加上 44 字节 WAV 头 */
export function pcm16ToWav(pcmBuffer, sampleRate = 16000) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // 单声道
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmBuffer.length, 40);
  return Buffer.concat([header, pcmBuffer]);
}

/**
 * 语音转写（语音输入口径：speech:true，跳过人声分离，带低置信度过滤）
 * @param {Buffer} pcmBuffer 16k 单声道 Int16LE PCM
 * @returns {Promise<{text:string, language:string, segments:Array, backend:string, model:string}>}
 */
export async function transcribePcm(pcmBuffer, { sampleRate = 16000, language, timeoutMs = TRANSCRIBE_TIMEOUT_MS } = {}) {
  const url = asrUrl();
  const wav = pcm16ToWav(pcmBuffer, sampleRate);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        audioBase64: wav.toString('base64'),
        filename: 'voice.wav',
        speech: true, // 语音输入：跳过 Demucs、用语音提示词、过滤低置信度结果
        language: language || undefined,
      }),
      signal: controller.signal,
    });
  } catch (err) {
    if (err.name === 'AbortError') throw new Error(`ASR 识别超时（${Math.round(timeoutMs / 1000)} 秒）`);
    throw new Error(`ASR 服务不可用（${url}）：${err.message}`);
  } finally {
    clearTimeout(timer);
  }

  const raw = await resp.text();
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw new Error(`ASR 服务返回了非 JSON（${resp.status}）`);
  }
  if (!resp.ok || payload.ok === false) {
    throw new Error(`ASR 识别失败：${payload.error || `HTTP ${resp.status}`}`);
  }

  const segments = (payload.segments || []).map((s) => ({
    start: s.start,
    end: s.end,
    text: s.text,
    confidence: s.confidence,
  }));
  return {
    text: normalizeAsrText(payload.text),
    language: String(payload.language || ''),
    segments,
    backend: String(payload.backend || ''),
    model: String(payload.model || ''),
  };
}

/** Whisper 偶尔给中文配半角逗号/问号，统一成全角，避免影响之后的标点规则 */
function normalizeAsrText(raw) {
  return String(raw || '')
    .trim()
    .replace(/(?<=[\u4e00-\u9fff])\s*,\s*/g, '，')
    .replace(/(?<=[\u4e00-\u9fff])\s*\?\s*/g, '？')
    .replace(/(?<=[\u4e00-\u9fff])\s*!\s*/g, '！');
}

/** 查询 ASR 服务状态（给前端显示"已就绪 / 未运行"） */
export async function asrStatus() {
  const url = healthUrl();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  try {
    const resp = await fetch(url, { signal: controller.signal });
    const j = await resp.json();
    if (!j.ok) return { ok: false, error: j.error || 'ASR 服务未就绪' };
    return {
      ok: Boolean(j.loaded) && !j.error,
      backend: j.backend || '',
      model: j.model ? String(j.model).split(/[\\/]/).pop() : '',
      device: j.device || '',
      language: j.language || '',
      error: j.error || '',
    };
  } catch (err) {
    return { ok: false, error: err.name === 'AbortError' ? 'ASR 服务无响应' : '未检测到 ASR 服务' };
  } finally {
    clearTimeout(timer);
  }
}
