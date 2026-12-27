// 服务端本机 ASR / 说话人分离（Node 版 sherpa-onnx，WASM 内核，单线程）：
//   - SenseVoice-small(int8) 负责转写（8790 没开时的本机 ASR，也用于多人录音逐段转写）
//   - pyannote segmentation-3 + 3D-Speaker campplus 声纹做离线说话人分离
// 模型不入 git：node scripts/fetch-native-assets.mjs 下载（与 Android 离线包共用同一份文件）。
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const SHERPA_MODELS = {
  senseVoiceDir: process.env.SENSEVOICE_DIR || path.join(ROOT, 'data', 'models', 'sherpa', 'sense-voice'),
  diarizationDir: process.env.DIARIZATION_DIR || path.join(ROOT, 'data', 'models', 'sherpa', 'diarization'),
};
const svModel = path.join(SHERPA_MODELS.senseVoiceDir, 'model.int8.onnx');
const svTokens = path.join(SHERPA_MODELS.senseVoiceDir, 'tokens.txt');
const segModel = path.join(SHERPA_MODELS.diarizationDir, 'sherpa-onnx-pyannote-segmentation-3-0', 'model.onnx');
const embModel = path.join(SHERPA_MODELS.diarizationDir, '3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx');

let sherpa = null;
let sherpaErr = '';

function loadSherpa() {
  if (sherpa) return sherpa;
  if (sherpaErr) throw new Error(sherpaErr);
  try {
    sherpa = require('sherpa-onnx');
    return sherpa;
  } catch (err) {
    sherpaErr = `sherpa-onnx Node 包不可用：${err.message || err}`;
    throw new Error(sherpaErr);
  }
}

function pkgAvailable() {
  try {
    require.resolve('sherpa-onnx');
    return true;
  } catch {
    return false;
  }
}

let recognizer = null;
let recReady = false;
let diarizer = null;
let diarReady = false;
let diarCfgKey = '';

// 状态（不加载模型，只看包与文件在不在）；ready 表示本次进程里是否已经加载过
export function sherpaStatus() {
  const svMissing = [svModel, svTokens].filter((f) => !existsSync(f));
  const diarMissing = [segModel, embModel].filter((f) => !existsSync(f));
  const pkgOk = pkgAvailable();
  const svOk = pkgOk && svMissing.length === 0;
  const diarOk = svOk && diarMissing.length === 0;
  return {
    ok: svOk,
    package: pkgOk ? 'sherpa-onnx' : '',
    sensevoice: {
      ok: svOk,
      model: 'SenseVoice-small (int8)',
      error: !pkgOk
        ? sherpaErr || '未安装 sherpa-onnx（npm install）'
        : svMissing.length
          ? `缺少模型文件：${svMissing.map((f) => path.relative(ROOT, f)).join('、')}`
          : '',
      ready: recReady,
    },
    diarization: {
      ok: diarOk,
      model: 'pyannote segmentation-3 + 3D-Speaker campplus (zh-cn)',
      error: !pkgOk
        ? sherpaErr || '未安装 sherpa-onnx'
        : !svOk
          ? 'SenseVoice 模型不可用'
          : diarMissing.length
            ? `缺少分离模型：${diarMissing.map((f) => path.relative(ROOT, f)).join('、')}`
            : '',
      ready: diarReady,
    },
  };
}

function ensureRecognizer() {
  if (recognizer) return recognizer;
  const s = loadSherpa();
  recognizer = s.createOfflineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      senseVoice: { model: svModel, language: 'zh', useInverseTextNormalization: 1 },
      tokens: svTokens,
      numThreads: 2,
      provider: 'cpu',
      debug: 0,
    },
  });
  recReady = true;
  return recognizer;
}

function runRecognizer(samples) {
  const rec = ensureRecognizer();
  const stream = rec.createStream();
  stream.acceptWaveform(16000, samples);
  rec.decode(stream);
  const r = rec.getResult(stream);
  const clean = (s) => String(s || '').replace(/[<|>]/g, '').trim();
  return {
    text: String(r.text || '').replace(/\s+/g, ' ').trim(),
    lang: clean(r.lang),
    emotion: clean(r.emotion),
    event: clean(r.event),
  };
}

/** 整段 SenseVoice 转写（服务端本机 ASR，不依赖 8790）；samples 为 16k 单声道 Float32 */
export function senseVoiceTranscribe(samples) {
  const t0 = Date.now();
  const r = runRecognizer(samples);
  return {
    ...r,
    backend: 'sherpa-onnx · SenseVoice (server)',
    model: 'SenseVoice-small (int8)',
    segments: [],
    elapsedMs: Date.now() - t0,
  };
}

const DIAR_BASE = {
  segmentation: { pyannote: { model: segModel, windowShiftRatio: 0.1 }, numThreads: 2, debug: 0, provider: 'cpu' },
  embedding: { model: embModel, numThreads: 2, debug: 0, provider: 'cpu' },
};
const DIAR_EDGE = { minDurationOn: 0.3, minDurationOff: 0.5 };

function ensureDiarizer(numSpeakers = -1, threshold = 0.5) {
  const s = loadSherpa();
  const key = `${numSpeakers}|${threshold}`;
  if (diarizer) {
    if (key !== diarCfgKey) {
      diarizer.setConfig({ ...DIAR_BASE, clustering: { numClusters: numSpeakers, threshold }, ...DIAR_EDGE });
      diarCfgKey = key;
    }
    return diarizer;
  }
  diarizer = s.createOfflineSpeakerDiarization({ ...DIAR_BASE, clustering: { numClusters: numSpeakers, threshold }, ...DIAR_EDGE });
  diarCfgKey = key;
  diarReady = true;
  return diarizer;
}

/**
 * 说话人分离 + 逐段 SenseVoice 转写（16k 单声道 Float32）。
 * 相邻同说话人且间隔 <0.35s 的段合并；空文本 / 短于 0.1s 的段丢弃；说话人按首次出现重编号为 0..K-1。
 * @returns {{durationSec:number, speakerCount:number, rawSegCount:number, elapsedMs:number, segments:Array<{start:number,end:number,speaker:number,text:string,lang:string,emotion:string,event:string}>}}
 */
export function diarizeAndRecognize(samples, { numSpeakers = -1, threshold = 0.5 } = {}) {
  const t0 = Date.now();
  const sd = ensureDiarizer(numSpeakers, threshold);
  const raw = sd.process(samples);

  const merged = [];
  for (const seg of raw) {
    const last = merged[merged.length - 1];
    if (last && last.speaker === seg.speaker && seg.start - last.end < 0.35) {
      last.end = seg.end;
      last.confidence = Math.min(last.confidence ?? 1, seg.confidence ?? 1);
    } else {
      merged.push({ ...seg });
    }
  }

  const labelMap = new Map();
  const segs = [];
  for (const seg of merged) {
    if (!labelMap.has(seg.speaker)) labelMap.set(seg.speaker, labelMap.size);
    const a = Math.max(0, Math.floor(seg.start * 16000));
    const b = Math.min(samples.length, Math.ceil(seg.end * 16000));
    if (b - a < 1600) continue;
    const r = runRecognizer(samples.subarray(a, b));
    if (!r.text) continue;
    segs.push({
      start: Number(seg.start.toFixed(2)),
      end: Number(seg.end.toFixed(2)),
      speaker: labelMap.get(seg.speaker),
      text: r.text,
      lang: r.lang,
      emotion: r.emotion,
      event: r.event,
    });
  }

  // 丢掉空文本段后再压紧编号
  const remap = new Map();
  for (const s of segs) {
    if (!remap.has(s.speaker)) remap.set(s.speaker, remap.size);
    s.speaker = remap.get(s.speaker);
  }
  return {
    durationSec: Number((samples.length / 16000).toFixed(2)),
    speakerCount: remap.size,
    rawSegCount: raw.length,
    elapsedMs: Date.now() - t0,
    segments: segs,
  };
}
