// 浏览器端 ASR 的主线程封装：把 16k 单声道 Float32Array 交给 Worker 里的 Whisper。

let worker = null;
let seq = 0;
let loaded = false;
let lastDebug = null;
const pending = new Map();

function ensureWorker() {
  if (!worker) {
    worker = new Worker('/asr-worker.mjs', { type: 'module' });
    worker.onmessage = (e) => {
      const m = e.data || {};
      if (m.type === 'progress' || m.type === 'debug') {
        lastDebug = m;
        for (const p of pending.values()) {
          if (p.onProgress) p.onProgress(m);
        }
        return;
      }
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (m.type === 'result' || m.type === 'ready') {
        loaded = true;
        p.resolve(m.type === 'result' ? m.text || '' : '');
      } else if (m.type === 'error') {
        const tail = lastDebug && lastDebug.file ? `（最后一步：${lastDebug.file}）` : '';
        p.reject(new Error((m.message || '浏览器 ASR 失败') + tail));
      }
    };
    worker.onerror = (e) => {
      const err = new Error('浏览器 ASR 线程出错：' + ((e && e.message) || 'worker error'));
      for (const p of pending.values()) p.reject(err);
      pending.clear();
      worker = null;
    };
  }
  return worker;
}

export function isBrowserAsrLoaded() {
  return loaded;
}

/**
 * @param {Float32Array} samples 16k 单声道，-1..1
 * @param {{ model?: string, language?: string, onProgress?: (p:object)=>void }} opts
 * @returns {Promise<string>} 识别文字
 */
export function transcribeInBrowser(samples, opts = {}) {
  const { model = 'onnx-community/whisper-base', language = 'zh', onProgress, modelHost, modelTemplate } = opts;
  const w = ensureWorker();
  const id = ++seq;
  // 复制一份再 transfer，原始 samples 还要留给语气分析
  const copy = new Float32Array(samples);
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, onProgress });
    w.postMessage({ id, type: 'transcribe', samples: copy, model, language, modelHost, modelTemplate }, [copy.buffer]);
  });
}
