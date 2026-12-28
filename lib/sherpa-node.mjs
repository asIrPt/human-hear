// 服务端本机 ASR / 说话人分离（sherpa-onnx）：
//   - 转写：SenseVoice-small(int8)（8790 没开时的本机 ASR，也用于多人录音逐段转写）
//   - 分离：pyannote segmentation-3(int8) + 3D-Speaker campplus 声纹
// 运行时优先用原生多线程包 sherpa-onnx-node（实测 16s 双人 0.7s / 57s 四人 3.4s），
// 没有对应平台原生包时自动退回 WASM 单线程包 sherpa-onnx。
// 模型不入 git：node scripts/fetch-native-assets.mjs 下载（与 Android 离线包共用同一份文件）。
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import os from 'node:os';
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
const segDir = path.join(SHERPA_MODELS.diarizationDir, 'sherpa-onnx-pyannote-segmentation-3-0');
const segModelInt8 = path.join(segDir, 'model.int8.onnx');
const segModelFp32 = path.join(segDir, 'model.onnx');
const segModel = existsSync(segModelInt8) ? segModelInt8 : segModelFp32;
const embModel = path.join(SHERPA_MODELS.diarizationDir, '3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx');

// 原生（CPU 多线程）优先；线程数取一半核数，1–4
const CORES = (os.availableParallelism ? os.availableParallelism() : (os.cpus() || []).length) || 2;
const THREADS = Math.max(1, Math.min(4, Math.floor(CORES / 2) || 1));

let impl = null; // 原生 addon 或 WASM 包
let runtime = ''; // 'native' | 'wasm' | ''
let loadErr = '';

function tryRequire(name) {
  try {
    return require(name);
  } catch {
    return null;
  }
}

function loadImpl() {
  if (impl) return impl;
  if (loadErr) throw new Error(loadErr);
  const native = tryRequire('sherpa-onnx-node');
  if (native && native.OfflineRecognizer && native.OfflineSpeakerDiarization) {
    impl = native;
    runtime = 'native';
    return impl;
  }
  const wasm = tryRequire('sherpa-onnx');
  if (wasm && wasm.createOfflineRecognizer) {
    impl = wasm;
    runtime = 'wasm';
    return impl;
  }
  loadErr = '未安装 sherpa-onnx-node / sherpa-onnx（在项目目录 npm install）';
  throw new Error(loadErr);
}

// 运行时探测（不加载模型）：原生包可用优先 native，否则 wasm，都没有空字符串
function detectRuntime() {
  if (runtime) return runtime;
  if (tryRequire('sherpa-onnx-node')) return 'native';
  if (tryRequire('sherpa-onnx')) return 'wasm';
  return '';
}

function pkgAvailable() {
  return Boolean(detectRuntime());
}

let recognizer = null;
let recReady = false;
let diarizer = null;
let diarReady = false;
let diarCfgKey = '';

// 状态（不加载模型，只看包与文件在不在）；ready 表示本次进程里是否已经加载过
export function sherpaStatus() {
  const svMissing = [svModel, svTokens].filter((f) => !existsSync(f));
  const diarMissing = [embModel, ...(existsSync(segModelInt8) || existsSync(segModelFp32) ? [] : [path.join(segDir, 'model[.int8].onnx')])].filter((f) => !existsSync(f));
  const rt = detectRuntime();
  const pkgOk = Boolean(rt);
  const svOk = pkgOk && svMissing.length === 0;
  const diarOk = svOk && diarMissing.length === 0;
  return {
    ok: svOk,
    runtime: rt,
    package: rt === 'native' ? 'sherpa-onnx-node' : rt === 'wasm' ? 'sherpa-onnx' : '',
    threads: THREADS,
    sensevoice: {
      ok: svOk,
      model: 'SenseVoice-small (int8)',
      error: !pkgOk
        ? loadErr || '未安装 sherpa-onnx-node / sherpa-onnx（npm install）'
        : svMissing.length
          ? `缺少模型文件：${svMissing.map((f) => path.relative(ROOT, f)).join('、')}`
          : '',
      ready: recReady,
    },
    diarization: {
      ok: diarOk,
      model: 'pyannote segmentation-3 + 3D-Speaker campplus (zh-cn)',
      error: !pkgOk
        ? loadErr || '未安装 sherpa-onnx-node / sherpa-onnx'
        : !svOk
          ? 'SenseVoice 模型不可用'
          : diarMissing.length
            ? `缺少分离模型：${diarMissing.map((f) => path.relative(ROOT, f)).join('、')}`
            : '',
      ready: diarReady,
    },
  };
}

function asrConfig() {
  return {
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      senseVoice: { model: svModel, language: 'zh', useInverseTextNormalization: 1 },
      tokens: svTokens,
      numThreads: THREADS,
      provider: 'cpu',
      debug: 0,
    },
  };
}

function ensureRecognizer() {
  if (recognizer) return recognizer;
  const s = loadImpl();
  recognizer = runtime === 'native' ? new s.OfflineRecognizer(asrConfig()) : s.createOfflineRecognizer(asrConfig());
  recReady = true;
  return recognizer;
}

function runRecognizer(samples) {
  const rec = ensureRecognizer();
  const stream = rec.createStream();
  if (runtime === 'native') stream.acceptWaveform({ samples, sampleRate: 16000 });
  else stream.acceptWaveform(16000, samples);
  rec.decode(stream);
  const r = rec.getResult(stream);
  const clean = (s) => String(s || '').replace(/[<|>]/g, '').trim();
  return {
    text: String(r.text || '').replace(/\s+/g, ' ').trim(),
    lang: clean(r.lang || r.language),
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

const DIAR_EDGE = { minDurationOn: 0.3, minDurationOff: 0.5 };

function diarBase() {
  return {
    segmentation: { pyannote: { model: segModel, windowShiftRatio: 0.1 }, numThreads: THREADS, debug: 0, provider: 'cpu' },
    embedding: { model: embModel, numThreads: THREADS, debug: 0, provider: 'cpu' },
  };
}

function ensureDiarizer(numSpeakers = -1, threshold = 0.5) {
  const s = loadImpl();
  const key = `${numSpeakers}|${threshold}`;
  if (diarizer) {
    if (key !== diarCfgKey) {
      try {
        if (runtime === 'native') {
          diarizer.setConfig({ clustering: { numClusters: numSpeakers, threshold } });
        } else {
          diarizer.setConfig({ ...diarBase(), clustering: { numClusters: numSpeakers, threshold }, ...DIAR_EDGE });
        }
        diarCfgKey = key;
      } catch {
        /* 改聚类参数失败就沿用原配置 */
      }
    }
    return diarizer;
  }
  const cfg = { ...diarBase(), clustering: { numClusters: numSpeakers, threshold }, ...DIAR_EDGE };
  diarizer = runtime === 'native' ? new s.OfflineSpeakerDiarization(cfg) : s.createOfflineSpeakerDiarization(cfg);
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
