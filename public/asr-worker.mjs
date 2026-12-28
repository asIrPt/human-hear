// 浏览器端离线 ASR：transformers.js + onnxruntime-web(WASM) 跑 Whisper。
// 库文件由本机服务 /vendor 提供；模型从 hf-mirror.com 拉取（首次使用下载，之后走浏览器缓存）。
// 只在模块 Worker 里运行，避免卡住页面。

import { pipeline, env } from '/vendor/transformers/transformers.min.js';

// 调试/诊断：把 worker 里的网络失败回报给页面（页面据此显示"卡在哪个地址"）
const __origFetch = self.fetch.bind(self);
self.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : (input && input.url) || String(input);
  try {
    const r = await __origFetch(input, init);
    self.postMessage({ type: 'debug', status: 'fetch-ok', file: `${url} -> ${r.status}` });
    return r;
  } catch (e) {
    self.postMessage({ type: 'debug', status: 'fetch-ERR', file: `${url} :: ${e.message}` });
    throw e;
  }
};

env.allowLocalModels = false;
env.useBrowserCache = true;

// 模型文件来源（优先级从高到低）：
//  local —— App 包内自带（页面消息里带 modelHost=origin+'/models/'，完全离线）
//  home  —— 同源 /api/hf/（本机 Node 服务代理到 hf-mirror 并缓存，绕开 CORS）
//  hf    —— 直连 hf-mirror（纯静态兜底，可能被 CORS 拦）
const origin = (self.location && self.location.origin) || '';
const HF_MIRROR = 'https://hf-mirror.com/';
let modelSource = '';
let transcriberPromise = null;
let currentModel = '';
let currentDtype = '';

function applyModelSource(source, host, template) {
  if (source === 'local') {
    env.remoteHost = host;
    env.remotePathTemplate = template || '{model}/';
  } else if (source === 'home') {
    env.remoteHost = `${origin}/api/hf/`;
    env.remotePathTemplate = '{model}/resolve/{revision}/';
  } else {
    env.remoteHost = HF_MIRROR;
    env.remotePathTemplate = '{model}/resolve/{revision}/';
  }
  if (modelSource !== source || host !== env.remoteHost) {
    modelSource = source;
    transcriberPromise = null;
    currentModel = '';
    currentDtype = '';
  }
}

applyModelSource(origin && origin.startsWith('http') && !origin.startsWith('file:') ? 'home' : 'hf');
if (env.backends && env.backends.onnx && env.backends.onnx.wasm) {
  env.backends.onnx.wasm.wasmPaths = '/vendor/ort/';
  // 本地 server.mjs 已带 COOP/COEP（crossOriginIsolated），浏览器支持 WASM 多线程时按核数开 1–4 线程；
  // 纯静态托管通常没有这些响应头，自动退回单线程
  const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 1;
  const isolated = typeof self !== 'undefined' && Boolean(self.crossOriginIsolated);
  env.backends.onnx.wasm.numThreads = isolated ? Math.max(1, Math.min(4, cores - 1)) : 1;
}

/**
 * Whisper 在静音/纯噪声上容易输出固定套话或复读机，直接丢掉（与 PC 端 8790 的过滤口径一致）。
 */
function cleanAsrText(raw) {
  let t = String(raw || '').trim();
  if (!t) return '';
  const lower = t.toLowerCase();
  const junk = ['字幕', 'amara', '请不吝', '点赞', '订阅', '谢谢观看', '感谢观看', 'thank you for watching', 'thanks for watching', 'subscribe', '明镜', '字幕组', '字幕組'];
  if (junk.some((k) => lower.includes(k))) return '';
  // 同一小段（1~4 个字）连续重复 ≥ 6 次，视为幻听
  for (let len = 1; len <= 4; len++) {
    for (let i = 0; i + len * 6 <= t.length; i++) {
      const unit = t.slice(i, i + len);
      if (unit.trim() && t.slice(i, i + len * 6) === unit.repeat(6)) return '';
    }
  }
  // 中文后的半角标点统一成全角（与 8790 那边的口径一致）
  return t
    .replace(/(?<=[\u4e00-\u9fff])\s*,\s*/g, '，')
    .replace(/(?<=[\u4e00-\u9fff])\s*\?\s*/g, '？')
    .replace(/(?<=[\u4e00-\u9fff])\s*!\s*/g, '！');
}

function getTranscriber(model, dtype) {
  if (!transcriberPromise || currentModel !== model || currentDtype !== dtype) {
    currentModel = model;
    currentDtype = dtype;
    transcriberPromise = pipeline('automatic-speech-recognition', model, {
      dtype,
      device: 'wasm',
      progress_callback: (p) => {
        if (!p) return;
        if (p.status === 'progress' || p.status === 'download' || p.status === 'initiate' || p.status === 'done') {
          self.postMessage({
            type: 'progress',
            status: p.status,
            file: p.file || '',
            loaded: p.loaded || 0,
            total: p.total || 0,
          });
        }
      },
    });
  }
  return transcriberPromise;
}

self.onmessage = async (e) => {
  const { id, type, samples, model, language, modelHost, modelTemplate } = e.data || {};
  try {
    if (type === 'transcribe') {
      const wantModel = model || 'onnx-community/whisper-base';
      if (modelHost) applyModelSource('local', modelHost, modelTemplate);
      let transcriber;
      try {
        try {
          transcriber = await getTranscriber(wantModel, 'q8');
        } catch (firstErr) {
          // 包内模型/同源代理不可用时，退回直连 hf-mirror 再试一次
          if (modelSource !== 'hf') {
            applyModelSource('hf');
            transcriber = await getTranscriber(wantModel, 'q8');
          } else {
            throw firstErr;
          }
        }
      } catch (secondErr) {
        // q8 量化文件缺失/加载失败时退回 q4
        transcriberPromise = null;
        transcriber = await getTranscriber(wantModel, 'q4');
      }
      const options = {
        task: 'transcribe',
        chunk_length_s: 30,
        stride_length_s: 5,
      };
      if (language) options.language = language;
      const out = await transcriber(samples, options);
      const rawText = Array.isArray(out) ? out.map((o) => o.text || '').join('') : out && out.text ? out.text : '';
      self.postMessage({ type: 'result', id, text: cleanAsrText(rawText) });
    } else if (type === 'warmup') {
      await getTranscriber(model || 'onnx-community/whisper-base', 'q8');
      self.postMessage({ type: 'ready', id });
    }
  } catch (err) {
    const stack = String((err && err.stack) || '').split('\n').slice(0, 4).join(' | ').slice(0, 500);
    self.postMessage({ type: 'error', id, message: String((err && err.message) || err), stack });
  }
};
