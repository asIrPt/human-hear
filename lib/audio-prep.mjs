// 送 ASR 前的音频前处理（纯 ESM，浏览器 / Node 通用）。
// 只作用于"交给语音识别的那份拷贝"，语气分析仍然使用原始采样（绝对音量/停顿特征不能被改）。

const FRAME_MS = 20;

function frameDb(samples, frameLen) {
  const n = Math.max(1, Math.floor(samples.length / frameLen));
  const db = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    let sum = 0;
    const start = f * frameLen;
    const end = Math.min(samples.length, start + frameLen);
    for (let i = start; i < end; i++) {
      const v = samples[i];
      sum += v * v;
    }
    const rms = Math.sqrt(sum / Math.max(1, end - start));
    db[f] = rms > 0 ? 20 * Math.log10(rms) : -120;
  }
  return db;
}

/**
 * 静音裁剪 + 长停顿压缩 + 峰值归一化。
 *  - 20ms 帧能量估计底噪（10 分位），语音阈值 = max(-52 dBFS, 底噪 + 8dB)
 *  - 去掉首尾静音（各留 150ms padding）
 *  - 中间超过 0.7 秒的停顿压缩到约 0.5 秒（短停顿原样保留）
 *  - 峰值归一到 0.7（约 -3dBFS），增益上限 8 倍（约 +18dB）
 * @param {Float32Array} input 16k 单声道 -1..1
 * @returns {{samples: Float32Array, origSec: number, sec: number, gain: number, trimmedSec: number, silent: boolean}}
 */
export function prepareForAsr(input, sampleRate = 16000) {
  const samples = input instanceof Float32Array ? input : new Float32Array(input || []);
  const origSec = samples.length / sampleRate;
  if (!samples.length) {
    return { samples, origSec: 0, sec: 0, gain: 1, trimmedSec: 0, silent: true };
  }

  const frameLen = Math.max(1, Math.round((sampleRate * FRAME_MS) / 1000)); // 16k 时 320
  const db = frameDb(samples, frameLen);

  // 底噪：取能量最低的 10% 帧
  const sorted = Array.from(db).sort((a, b) => a - b);
  const floor = sorted[Math.floor(sorted.length * 0.1)];
  const threshold = Math.max(-52, floor + 8);

  let first = -1;
  let last = -1;
  for (let f = 0; f < db.length; f++) {
    if (db[f] >= threshold) {
      if (first < 0) first = f;
      last = f;
    }
  }

  // 整段都没过阈值：整段静音，原样返回并标记
  if (first < 0) {
    return { samples, origSec, sec: origSec, gain: 1, trimmedSec: 0, silent: true };
  }

  const padFrames = Math.max(1, Math.round((0.15 * sampleRate) / frameLen));
  const keepFrames = Math.max(1, Math.round((0.5 * sampleRate) / frameLen));
  const compressFrames = Math.max(keepFrames + 1, Math.round((0.7 * sampleRate) / frameLen));

  const keep = new Uint8Array(db.length);
  for (let f = Math.max(0, first - padFrames); f <= Math.min(db.length - 1, last + padFrames); f++) keep[f] = 1;

  // 压缩中间过长的静音段：只保留前 keepFrames 帧
  let f = first;
  while (f <= last) {
    if (db[f] >= threshold) {
      f++;
      continue;
    }
    let g = f;
    while (g <= last && db[g] < threshold) g++;
    if (g - f > compressFrames) {
      for (let k = f + keepFrames; k < g; k++) keep[k] = 0;
    }
    f = g;
  }

  // 按保留帧拼出新数组
  let outLen = 0;
  for (let i = 0; i < keep.length; i++) {
    if (!keep[i]) continue;
    const s = i * frameLen;
    outLen += Math.min(samples.length, s + frameLen) - s;
  }
  const out = new Float32Array(outLen);
  let w = 0;
  for (let i = 0; i < keep.length; i++) {
    if (!keep[i]) continue;
    const s = i * frameLen;
    const e = Math.min(samples.length, s + frameLen);
    out.set(samples.subarray(s, e), w);
    w += e - s;
  }

  // 峰值归一化
  let peak = 0;
  for (let i = 0; i < out.length; i++) {
    const a = Math.abs(out[i]);
    if (a > peak) peak = a;
  }
  let gain = 1;
  if (peak > 1e-4) gain = Math.min(8, 0.7 / peak);
  const final = new Float32Array(out.length);
  for (let i = 0; i < out.length; i++) final[i] = Math.max(-1, Math.min(1, out[i] * gain));

  return {
    samples: final,
    origSec,
    sec: final.length / sampleRate,
    gain,
    trimmedSec: Math.max(0, origSec - final.length / sampleRate),
    silent: false,
  };
}

/** Float32(-1..1) → Int16 PCM（给 Node 侧 Buffer.from(int16.buffer) 或编码 base64 用） */
export function floatsToPcm16(samples) {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}
