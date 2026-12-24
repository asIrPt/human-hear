// 语气（prosody）分析：参考 AI-hear（MIT，asIrPt/AI-hear）的 prosody-core 口径，
// 从纯 JS 逐帧测量出发。输入是 16k 单声道 PCM（浏览器解码后送来），输出可读的语音特征 + 语气信号。
// 与 AI-hear 的差别：多了自相关基频检测（不依赖外部 ASR）、重音按时间片段给出、并把语气特征转成提示卡信号。
//
// 与音乐分析的区别：
//   - 只关心语速、停顿、音高起伏、音量变化，不报调性/情感标签
//   - 音高只统计清晰度够的帧，并剔除八度离群（自相关偶发跳高八度）
//   - 停顿按相对电平判定，阈值随录音电平浮动，不写死

export const TARGET_RATE = 16000;

/** 比语音电平低多少 dB 算「静音」 */
const PAUSE_BELOW_DB = 20;
/** 短于这个时长的静音不算停顿（那是词间换气） */
const MIN_PAUSE_SEC = 0.25;
/** 音高只用清晰度不低于此值的帧 */
const MIN_CLARITY = 0.6;
/** 句尾看时间上最后这么长的一段 */
const TAIL_WINDOW_SEC = 0.4;
/** 重音：高出基线的音高与响度阈值 */
const EMPHASIS_SEMITONES = 2;
const EMPHASIS_DB = 4;
/** 轮廓判定：前后半段中位音高差超过这个值才算上行/下行 */
const CONTOUR_SEMITONES = 1;

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

const round = (value, digits = 2) => (Number.isFinite(value) ? Number(value.toFixed(digits)) : null);
const ampToDb = (value) => 20 * Math.log10(Math.max(value, 1e-9));
const hzToMidi = (hz) => 69 + 12 * Math.log2(hz / 440);
const midiToHz = (midi) => 440 * 2 ** ((midi - 69) / 12);

function noteName(hz) {
  const midi = Math.round(hzToMidi(hz));
  return `${NOTE_NAMES[((midi % 12) + 12) % 12]}${Math.floor(midi / 12) - 1}`;
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function median(values) {
  if (!values.length) return null;
  return percentile([...values].sort((a, b) => a - b), 0.5);
}

function mean(values) {
  if (!values.length) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function std(values) {
  const m = mean(values);
  if (m == null) return null;
  return Math.sqrt(values.reduce((s, v) => s + (v - m) ** 2, 0) / values.length);
}

// ── PCM 输入 ──────────────────────────────────────────────────────────

/** Int16 PCM → Float32（归一化到 -1..1） */
export function pcm16ToFloat(int16) {
  const out = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) out[i] = int16[i] / 32768;
  return out;
}

// ── 逐帧测量：电平 + 基频 ──────────────────────────────────────────────

/**
 * 归一化自相关基频检测。
 * 返回 { frequency, clarity }，clarity 是归一化自相关峰值（0..1）。
 * 先找全局最大峰，再优先取更短周期的次峰（>=0.9 倍最大峰），避免把周期判成两倍而掉一个八度。
 */
function detectPitch(frame, sampleRate, fmin, fmax) {
  const n = frame.length;
  const minLag = Math.max(2, Math.floor(sampleRate / fmax));
  const maxLag = Math.min(n - 2, Math.ceil(sampleRate / fmin));
  if (maxLag <= minLag) return null;

  // 去均值
  let avg = 0;
  for (let i = 0; i < n; i++) avg += frame[i];
  avg /= n;
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = frame[i] - avg;

  // 前缀平方和，用于归一化
  const energy = new Float32Array(n + 1);
  for (let i = 0; i < n; i++) energy[i + 1] = energy[i] + x[i] * x[i];
  if (energy[n] < 1e-8) return null;

  const corr = new Float32Array(maxLag + 1);
  let maxR = 0;
  let maxLagAt = -1;
  for (let lag = minLag; lag <= maxLag; lag++) {
    const e0 = energy[n - lag] - energy[0];
    const e1 = energy[n] - energy[lag];
    if (e0 <= 1e-9 || e1 <= 1e-9) continue;
    let sum = 0;
    for (let i = 0; i < n - lag; i++) sum += x[i] * x[i + lag];
    const r = sum / Math.sqrt(e0 * e1);
    corr[lag] = r;
    if (r > maxR) {
      maxR = r;
      maxLagAt = lag;
    }
  }
  if (maxLagAt < 0 || maxR < 0.3) return null;

  // 取更短周期的候选峰
  let lag = maxLagAt;
  for (let l = minLag + 1; l < maxLagAt; l++) {
    if (corr[l] >= corr[l - 1] && corr[l] >= corr[l + 1] && corr[l] >= 0.9 * maxR) {
      lag = l;
      break;
    }
  }

  // 抛物线插值提高精度
  let refined = lag;
  if (lag > minLag && lag < maxLag) {
    const a = corr[lag - 1];
    const b = corr[lag];
    const c = corr[lag + 1];
    const denom = a - 2 * b + c;
    if (Math.abs(denom) > 1e-9) refined = lag + (0.5 * (a - c)) / denom;
  }
  const frequency = sampleRate / refined;
  if (frequency < fmin || frequency > fmax) return null;
  return { frequency, clarity: Math.min(1, Math.max(0, maxR)) };
}

/**
 * 逐帧提取：每 20ms 一帧（窗长 40ms）。
 * @param {Float32Array} samples 单声道 PCM，范围 -1..1
 * @param {number} sampleRate 采样率（建议 16000）
 * @returns {{ duration:number, frames:Array<{time:number, rms:number, db:number, pitch:object|null}>, loudness:object }}
 */
export function extractFrames(samples, sampleRate = TARGET_RATE, opts = {}) {
  const frameMs = opts.frameMs ?? 40;
  const hopMs = opts.hopMs ?? 20;
  const fmin = opts.fmin ?? 60;
  const fmax = opts.fmax ?? 450;
  const frameSize = Math.round((sampleRate * frameMs) / 1000);
  const hop = Math.round((sampleRate * hopMs) / 1000);
  const n = samples.length;
  const duration = n / sampleRate;

  const frames = [];
  if (n < frameSize) {
    return { duration, frames, loudness: summarizeLoudness(samples) };
  }

  for (let start = 0; start + frameSize <= n; start += hop) {
    let sumSq = 0;
    for (let i = start; i < start + frameSize; i++) sumSq += samples[i] * samples[i];
    const rms = Math.sqrt(sumSq / frameSize);
    const db = ampToDb(rms);
    const time = (start + frameSize / 2) / sampleRate;
    let pitch = null;
    // 电平太低的帧不做基频检测
    if (db > -60) pitch = detectPitch(samples.subarray(start, start + frameSize), sampleRate, fmin, fmax);
    frames.push({
      time: round(time, 3),
      rms: round(rms, 6),
      db: round(db, 1),
      pitch: pitch ? { voiced: true, clarity: round(pitch.clarity, 2), frequency: round(pitch.frequency, 1) } : null,
    });
  }

  return { duration, frames, loudness: summarizeLoudness(samples) };
}

function summarizeLoudness(samples) {
  const n = samples.length;
  if (!n) return { rmsDb: null, peakDb: null };
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < n; i++) {
    const v = samples[i];
    sumSq += v * v;
    const a = Math.abs(v);
    if (a > peak) peak = a;
  }
  return {
    rmsDb: round(ampToDb(Math.sqrt(sumSq / n)), 1),
    peakDb: round(ampToDb(peak), 1),
  };
}

// ── 语气统计（口径对齐 AI-hear prosody-core）────────────────────────────

function frameView(analysis) {
  return (analysis.frames || []).map((frame) => {
    const pitch = frame.pitch;
    const usable = pitch && pitch.voiced && (pitch.clarity ?? 1) >= MIN_CLARITY;
    return {
      time: frame.time,
      db: ampToDb(frame.rms),
      midi: usable ? hzToMidi(pitch.frequency) : null,
      clarity: usable ? pitch.clarity : null,
    };
  });
}

/** 停顿：相对语音电平（90 分位）低 20 dB 以上、持续 ≥0.25 秒的段；首尾单独统计 */
function findPauses(frames, duration) {
  if (!frames.length) return { pauses: [], leadingSec: 0, trailingSec: 0, speechDb: null, pauseDb: null };
  const speechDb = percentile(frames.map((frame) => frame.db).sort((a, b) => a - b), 0.9);
  const pauseDb = speechDb - PAUSE_BELOW_DB;
  const frameSec = frames.length > 1 ? frames[1].time - frames[0].time : 0.02;

  const runs = [];
  let start = null;
  for (const frame of frames) {
    const quiet = frame.db < pauseDb;
    if (quiet && start == null) start = frame.time;
    if (!quiet && start != null) {
      runs.push({ start, end: frame.time });
      start = null;
    }
  }
  if (start != null) runs.push({ start, end: frames[frames.length - 1].time + frameSec });

  const leading = runs.find((run) => run.start <= 0.05);
  const trailing = runs.find((run) => run.end >= duration - 0.05);
  const pauses = runs
    .filter((run) => run !== leading && run !== trailing && run.end - run.start >= MIN_PAUSE_SEC)
    .map((run) => ({ start: round(run.start), end: round(run.end), sec: round(run.end - run.start) }));

  return {
    pauses,
    leadingSec: leading ? round(leading.end - leading.start) : 0,
    trailingSec: trailing ? round(trailing.end - trailing.start) : 0,
    speechDb: round(speechDb, 1),
    pauseDb: round(pauseDb, 1),
  };
}

/** 音高：清晰帧 → 剔除离中位数超过一个八度的帧 → 统计 */
function pitchStats(frames) {
  const pitched = frames.filter((frame) => frame.midi != null);
  const rough = median(pitched.map((frame) => frame.midi));
  const kept = rough == null ? pitched : pitched.filter((frame) => Math.abs(frame.midi - rough) <= 12);
  const midis = kept.map((frame) => frame.midi).sort((a, b) => a - b);
  const midi = median(midis);
  if (midi == null) {
    return { midi: null, low: null, high: null, spread: null, contour: null, contourDelta: null, tailDelta: null, frames: 0 };
  }

  const low = percentile(midis, 0.05);
  const high = percentile(midis, 0.95);
  const spread = Math.sqrt(midis.reduce((sum, value) => sum + (value - midi) ** 2, 0) / midis.length);

  // 前后半段必须按时间顺序切分
  const half = Math.floor(kept.length / 2);
  const firstHalf = median(kept.slice(0, half).map((frame) => frame.midi));
  const secondHalf = median(kept.slice(half).map((frame) => frame.midi));
  const contourDelta = firstHalf != null && secondHalf != null ? secondHalf - firstHalf : null;

  // 句尾看时间上的最后一段
  const lastTime = kept[kept.length - 1].time;
  const tail = kept.filter((frame) => frame.time >= lastTime - TAIL_WINDOW_SEC).map((frame) => frame.midi);
  const tailMedian = median(tail);

  return {
    midi,
    low,
    high,
    spread,
    contour:
      contourDelta == null
        ? null
        : contourDelta > CONTOUR_SEMITONES
          ? '上行'
          : contourDelta < -CONTOUR_SEMITONES
            ? '下行'
            : '平稳',
    contourDelta,
    tailDelta: tailMedian == null ? null : tailMedian - midi,
    frames: kept.length,
  };
}

/** 发声帧的下限：比语音电平低 25 dB，且不低于 -90 dB（排除数字静音） */
function speechFloor(speechDb) {
  return Math.max((speechDb ?? -60) - 25, -90);
}

/** 音量动态：发声帧的响度中位、波动、前后半段趋势 */
function dynamicsOf(frames, speechDb) {
  const floor = speechFloor(speechDb);
  const speech = frames.filter((f) => f.db >= floor);
  if (speech.length < 4) return { medianDb: null, variabilityDb: null, trend: null, rangeDb: null };
  const dbs = speech.map((f) => f.db).sort((a, b) => a - b);
  const rangeDb = round((percentile(dbs, 0.95) ?? 0) - (percentile(dbs, 0.1) ?? 0), 1);
  const med = median(dbs);
  const variability = std(dbs) ?? 0;
  let trend = null;
  if (speech.length >= 8) {
    const half = Math.floor(speech.length / 2);
    const a = mean(speech.slice(0, half).map((f) => f.db));
    const b = mean(speech.slice(half).map((f) => f.db));
    const diff = b - a;
    trend = diff > 1.5 ? '渐强' : diff < -1.5 ? '渐弱' : '平稳';
  }
  return { medianDb: round(med, 1), variabilityDb: round(variability, 1), trend, rangeDb };
}

/** 重音片段：音高比基线高 2 半音，或响度比中位高 4 dB；合并相邻帧，取最长的几段 */
function emphasisRegions(frames, baselineMidi, medianDb) {
  const marked = frames.map((f) => {
    const byPitch = baselineMidi != null && f.midi != null && f.midi - baselineMidi >= EMPHASIS_SEMITONES;
    const byLevel = medianDb != null && f.db >= medianDb + EMPHASIS_DB;
    return byPitch || byLevel;
  });
  const regions = [];
  let startIdx = -1;
  for (let i = 0; i <= frames.length; i++) {
    const on = i < frames.length && marked[i];
    if (on && startIdx < 0) startIdx = i;
    if (!on && startIdx >= 0) {
      const start = frames[startIdx].time;
      const end = frames[Math.min(i, frames.length - 1)].time;
      if (end - start >= 0.1) {
        const seg = frames.slice(startIdx, i);
        const pitchedSeg = seg.filter((f) => f.midi != null).map((f) => f.midi);
        regions.push({
          start: round(start),
          end: round(end),
          db: round(Math.max(...seg.map((f) => f.db)), 1),
          f0Delta: pitchedSeg.length && baselineMidi != null ? round(Math.max(...pitchedSeg) - baselineMidi, 1) : null,
        });
      }
      startIdx = -1;
    }
  }
  return regions.sort((a, b) => b.end - b.start - (a.end - a.start)).slice(0, 4).sort((a, b) => a.start - b.start);
}

function countUnits(text) {
  const s = String(text || '');
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length;
  if (cjk > 0) return { count: cjk, unit: '字' };
  const words = (s.match(/[A-Za-z0-9']+/g) || []).length;
  return { count: words, unit: '词' };
}

/**
 * 主入口：帧测量 + 可选转写文字 → 语气报告
 * @param {object} analysis extractFrames 的返回
 * @param {{ text?: string }} opts
 */
export function buildProsody(analysis, opts = {}) {
  const frames = frameView(analysis);
  const duration = analysis.duration || 0;
  const { pauses, leadingSec, trailingSec, speechDb, pauseDb } = findPauses(frames, duration);
  const pauseTotal = pauses.reduce((sum, item) => sum + item.sec, 0);
  const speakingSec = Math.max(0.1, duration - pauseTotal - leadingSec - trailingSec);

  const text = String(opts.text || '').trim();
  const { count: chars, unit } = countUnits(text);

  const stats = pitchStats(frames);
  const dyn = dynamicsOf(frames, speechDb);
  const emphasis = emphasisRegions(frames, stats.midi, dyn.medianDb);
  const loudness = analysis.loudness || {};

  // 轮廓点：给前端画图用，最多 150 个
  const step = Math.max(1, Math.ceil(frames.length / 150));
  const contour = [];
  for (let i = 0; i < frames.length; i += step) {
    const f = frames[i];
    contour.push({ t: round(f.time, 2), midi: f.midi == null ? null : round(f.midi, 1), db: round(f.db, 1) });
  }

  const hasPitch = stats.midi != null;
  const meanDb = loudness.rmsDb != null && loudness.rmsDb > -100 ? round(loudness.rmsDb, 1) : null;
  const peakDb = loudness.peakDb != null && loudness.peakDb > -100 ? round(loudness.peakDb, 1) : null;

  const prosody = {
    durationSec: round(duration, 1),
    characters: chars,
    unit,
    hasVoice: hasPitch || (meanDb != null && meanDb > -55),
    levels: { speechDb: speechDb ?? null, pauseDb: pauseDb ?? null },
    speechRate: {
      perSecTotal: chars ? round(chars / Math.max(duration, 0.1), 2) : null,
      perSecSpeaking: chars ? round(chars / speakingSec, 2) : null,
      speakingSec: round(speakingSec, 2),
    },
    pauses: {
      count: pauses.length,
      totalSec: round(pauseTotal, 2),
      ratio: round(pauseTotal / Math.max(duration, 0.1), 2),
      longestSec: pauses.length ? Math.max(...pauses.map((item) => item.sec)) : 0,
      leadingSec,
      trailingSec,
      detail: pauses,
    },
    pitch: {
      medianHz: hasPitch ? round(midiToHz(stats.midi), 0) : null,
      medianNote: hasPitch ? noteName(midiToHz(stats.midi)) : null,
      lowNote: stats.low == null ? null : noteName(midiToHz(stats.low)),
      highNote: stats.high == null ? null : noteName(midiToHz(stats.high)),
      rangeSemitones: stats.low == null ? null : Math.round(stats.high - stats.low),
      variabilitySemitones: round(stats.spread, 1),
      contour: stats.contour,
      contourDeltaSemitones: round(stats.contourDelta, 1),
      tailDeltaSemitones: round(stats.tailDelta, 1),
      frames: stats.frames,
    },
    loudness: {
      meanDb,
      peakDb,
      rangeDb: dyn.rangeDb,
      medianDb: dyn.medianDb,
      trend: dyn.trend,
      variabilityDb: dyn.variabilityDb,
    },
    emphasis,
    contour,
    comparedWith: 'AI-hear prosody-core 口径',
  };

  return { text: prosodyText(prosody), prosody };
}

/** 给模型看的中文描述：一句话一行，不堆 JSON */
export function prosodyText(p) {
  const { speechRate, pauses, pitch, loudness, emphasis } = p;
  const unit = p.unit || '字';
  const pitchLine =
    pitch.medianHz == null
      ? '音高：未检测到清晰音高'
      : `音高：中位 ${pitch.medianNote}（${pitch.medianHz} Hz）· 音域 ${pitch.lowNote}–${pitch.highNote}（${pitch.rangeSemitones} 半音）· 波动 ±${pitch.variabilitySemitones} 半音 · 轮廓${pitch.contour || '未知'} · 句尾 ${pitch.tailDeltaSemitones == null ? '未知' : `${pitch.tailDeltaSemitones} 半音`}`;
  const rateLine = speechRate.perSecTotal == null
    ? '语速：未提供转写文字，无法计算'
    : `语速：整段 ${speechRate.perSecTotal} ${unit}/秒，发声段内 ${speechRate.perSecSpeaking} ${unit}/秒`;
  const lines = [
    `${p.durationSec} 秒${p.characters ? ` · ${p.characters} ${unit}` : ''}`,
    rateLine,
    `停顿：${pauses.count} 次，共 ${pauses.totalSec} 秒（占 ${Math.round(pauses.ratio * 100)}%），最长 ${pauses.longestSec} 秒；首尾空白 ${pauses.leadingSec}/${pauses.trailingSec} 秒`,
    pitchLine,
    `音量：平均 ${loudness.meanDb ?? '—'} dB · 动态 ${loudness.rangeDb ?? '—'} dB · 趋势${loudness.trend || '未知'}`,
    `重音：${
      emphasis.length
        ? emphasis.map((item) => `第 ${item.start}–${item.end} 秒（${item.f0Delta != null && item.f0Delta > 0 ? '+' : ''}${item.f0Delta ?? 0} 半音 / ${item.db} dB）`).join('、')
        : '无明显重音'
    }`,
  ];
  return lines.join('\n');
}

// ── 语气 → 提示信号（接入 human-hear 的提示卡）──────────────────────────

export function prosodyToCues(p) {
  const cues = [];
  const push = (c) => cues.push(c);
  const pitch = p.pitch;
  const rate = p.speechRate;
  const unit = p.unit || '字';

  // 句尾走向
  if (pitch.tailDeltaSemitones != null) {
    if (pitch.tailDeltaSemitones >= 1.2) {
      push({
        id: 'tone-tail-rise',
        group: '语气',
        label: '句尾上扬',
        matched: [`句尾 +${pitch.tailDeltaSemitones} 半音`],
        note: '最后 0.4 秒的音高明显往上走，听起来像在反问、试探、期待回应，或者话没说完。',
        subtext: '语气往上走，可能带着反问、试探或期待回应',
        likelihood: 'medium',
        weight: 1.8,
        reply: '如果是提问或试探，直接给个明确回应，别让对方猜。',
      });
    } else if (pitch.tailDeltaSemitones <= -2.5) {
      push({
        id: 'tone-tail-fall',
        group: '语气',
        label: '句尾下沉',
        matched: [`句尾 ${pitch.tailDeltaSemitones} 半音`],
        note: '句尾音高往下掉得比平常多，语气在收束，可能偏疲惫、失落或有点冷。',
        subtext: '语气收束下沉，可能有点疲惫、失落或冷淡',
        likelihood: 'low',
        weight: 1.4,
        reply: '不必过度解读，但可以放软一点语气，或关心一句"你还好吗"。',
      });
    }
  }

  // 音高起伏
  if (pitch.variabilitySemitones != null && pitch.frames >= 15) {
    if (pitch.variabilitySemitones >= 3.0) {
      push({
        id: 'tone-expressive',
        group: '语气',
        label: '音高起伏大',
        matched: [`波动 ±${pitch.variabilitySemitones} 半音`],
        note: '音高波动比平时大，情绪比较外放，可能是激动、着急、兴奋，也可能在刻意强调。',
        subtext: '情绪起伏比较明显，可能激动、着急或兴奋',
        likelihood: 'medium',
        weight: 1.8,
        reply: '先接住情绪，再谈事情："我听出来你挺在意的，慢慢说。"',
      });
    } else if (pitch.variabilitySemitones <= 1.0) {
      push({
        id: 'tone-flat',
        group: '语气',
        label: '音高平坦',
        matched: [`波动 ±${pitch.variabilitySemitones} 半音`],
        note: '音高几乎是一条直线，语气很平，可能是在克制、敷衍、疲惫或情绪低落。',
        subtext: '语气很平，可能在克制情绪、敷衍，或者有点累',
        likelihood: 'medium',
        weight: 1.6,
        reply: '平淡可能是累，也可能是冷淡。别追问，先给空间或换个轻松话题。',
      });
    }
  }

  // 语速
  if (rate.perSecSpeaking != null && p.characters >= 4) {
    if (rate.perSecSpeaking >= 5.5) {
      push({
        id: 'tone-fast',
        group: '语气',
        label: '语速偏快',
        matched: [`${rate.perSecSpeaking} ${unit}/秒`],
        note: `发声段内约 ${rate.perSecSpeaking} ${unit}/秒，比日常说话快，可能急切、紧张或兴奋。`,
        subtext: '说得比较急，可能着急、紧张，或者很想让你马上回应',
        likelihood: 'medium',
        weight: 1.6,
        reply: '先回一句"我在听"，让对方知道你接收到了，再说你的回答。',
      });
    } else if (rate.perSecSpeaking <= 3.0) {
      push({
        id: 'tone-slow',
        group: '语气',
        label: '语速偏慢',
        matched: [`${rate.perSecSpeaking} ${unit}/秒`],
        note: `发声段内约 ${rate.perSecSpeaking} ${unit}/秒，说得偏慢，可能在斟酌、犹豫，或者情绪低落。`,
        subtext: '说得慢，可能在斟酌、犹豫，或者心里有点沉',
        likelihood: 'medium',
        weight: 1.6,
        reply: '别催，给对方一点停顿的空间，等对方把话说完。',
      });
    }
  }

  // 停顿
  const pa = p.pauses;
  if ((pa.count >= 2 && pa.ratio >= 0.18) || pa.longestSec >= 0.9) {
    push({
      id: 'tone-pauses',
      group: '语气',
      label: '停顿偏多/偏长',
      matched: [`${pa.count} 次`, `最长 ${pa.longestSec} 秒`],
      note: `话里有 ${pa.count} 次停顿，共 ${pa.totalSec} 秒（占 ${Math.round(pa.ratio * 100)}%），最长 ${pa.longestSec} 秒。停顿多可能是犹豫、斟酌、欲言又止，也可能只是想一下措辞。`,
      subtext: '话里停顿不少，可能在犹豫、斟酌，或有话没直说',
      likelihood: 'medium',
      weight: 1.8,
      reply: '别急着替对方把话说完，可以留白，或者说"不急，你慢慢说"。',
    });
  }
  if (pa.leadingSec >= 0.8) {
    push({
      id: 'tone-leading-pause',
      group: '语气',
      label: '开口前停顿',
      matched: [`${pa.leadingSec} 秒`],
      note: `开口前先停顿了 ${pa.leadingSec} 秒，可能是在组织语言、犹豫，或者不太想开这个口。`,
      subtext: '开口前迟疑了一下，可能有话不太好开口',
      likelihood: 'low',
      weight: 1.3,
      reply: '给对方一点安全感："没事，你想说什么都行。"',
    });
  }

  // 音量走势
  if (p.loudness.trend === '渐弱') {
    push({
      id: 'tone-fade',
      group: '语气',
      label: '音量渐弱',
      matched: ['越说越轻'],
      note: '后半段比前半段明显轻，越说越没底气，可能失望、退让，或者自己也不太确定。',
      subtext: '越说越轻，可能底气不足、有点失望或准备退让',
      likelihood: 'medium',
      weight: 1.5,
      reply: '如果对方在退让，可以主动接一句："你的想法呢？我想听听。"',
    });
  } else if (p.loudness.trend === '渐强') {
    push({
      id: 'tone-crescendo',
      group: '语气',
      label: '音量渐强',
      matched: ['越说越响'],
      note: '后半段比前半段明显响，情绪在往上走，可能着急、强调，或在施压。',
      subtext: '越说越响，情绪在升级，可能着急或在施压',
      likelihood: 'medium',
      weight: 1.6,
      reply: '语气先放稳，别跟着升级："我听到了，我们一件一件说。"',
    });
  }

  // 重音
  if (p.emphasis.length) {
    const at = p.emphasis.map((e) => `第 ${e.start} 秒`).join('、');
    push({
      id: 'tone-emphasis',
      group: '语气',
      label: '有加重音',
      matched: [at],
      note: `在 ${at} 附近明显加重，那几个字多半是对方真正想让你听进去的重点。`,
      subtext: '特意加重了某些字，那里是对方真正在意的重点',
      likelihood: 'medium',
      weight: 1.2,
      reply: '回应时先把对方加重的那个点接住。',
    });
  }

  return cues;
}
