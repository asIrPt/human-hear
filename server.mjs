import http from 'node:http';
import { readFile, stat, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pcm16ToFloat } from './lib/prosody.mjs';
import { transcribePcm, asrStatus } from './lib/asr.mjs';
import { sherpaStatus, senseVoiceTranscribe, diarizeAndRecognize } from './lib/sherpa-node.mjs';
import { chatCompletion, testLLM, chatOverview } from './lib/llm.mjs';
import { prepareForAsr, floatsToPcm16 } from './lib/audio-prep.mjs';
import { applyAsrFixes, stripAsrTrailingPeriod } from './lib/asr-fix.mjs';
import {
  analyzeTextFull,
  analyzeVoiceSamples,
  processVoiceWithLLM,
  analyzeChatFull,
  parseChat,
  MAX_CHAT_MESSAGES,
  TARGET_RATE,
} from './lib/pipeline.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const LIB_DIR = path.join(__dirname, 'lib');
const NODE_MODULES_DIR = path.join(__dirname, 'node_modules');
const MODEL_CACHE_DIR = path.join(__dirname, 'data', 'models');
const PORT = Number(process.env.PORT) || 5183;
const HOST = process.env.HOST || '127.0.0.1';
const VERSION = '0.8.4';
const MAX_BODY = 256 * 1024;
// 语音：16k 单声道 Int16，3 分钟约 5.8MB，base64 后约 7.7MB
const MAX_VOICE_BODY = 14 * 1024 * 1024;
// 聊天记录：200 条 × 每条几千字也够用
const MAX_CHAT_BODY = 2 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req, maxBytes = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new Error(`请求内容过大（上限 ${Math.round(maxBytes / 1024)}KB）`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

// ── 静态文件 ────────────────────────────────────────────────────────────
// 允许的扩展名集合用 null 表示不限制
async function serveFrom(baseDir, res, relPath, allowedExt) {
  let rel = relPath;
  try {
    rel = decodeURIComponent(relPath);
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }
  const filePath = path.normalize(path.join(baseDir, rel));
  if (!filePath.startsWith(baseDir)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  if (allowedExt && !allowedExt.has(ext)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
    return;
  }
  try {
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error('not a file');
    const data = await readFile(filePath);
    const type = MIME[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
  }
}

// ── 分析接口（pipeline.mjs 的薄封装；浏览器页面已直接跑同一套 pipeline）──

async function handleAnalyze(req, res) {
  const body = await readBody(req);
  const text = String(body.text ?? '').trim();
  if (!text) {
    sendJson(res, 400, { ok: false, error: '请先输入要分析的文字' });
    return;
  }
  if ([...text].length > 3000) {
    sendJson(res, 400, { ok: false, error: '文字太长了，先控制在 3000 字以内' });
    return;
  }
  const cfg = body.llm && typeof body.llm === 'object' ? body.llm : null;
  const out = await analyzeTextFull(text, cfg);
  sendJson(res, 200, { ok: true, result: out.result, llmError: out.llmError });
}

async function handleAnalyzeVoice(req, res) {
  const body = await readBody(req, MAX_VOICE_BODY);
  const b64 = typeof body.audio === 'string' ? body.audio : '';
  if (!b64) {
    sendJson(res, 400, { ok: false, error: '缺少音频数据' });
    return;
  }

  let pcmBuf;
  try {
    pcmBuf = Buffer.from(b64, 'base64');
  } catch {
    sendJson(res, 400, { ok: false, error: '音频数据不是合法的 base64' });
    return;
  }
  const sampleCount = Math.floor(pcmBuf.length / 2);
  const int16 = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) int16[i] = pcmBuf.readInt16LE(i * 2);

  const samples = pcm16ToFloat(int16);
  const duration = samples.length / TARGET_RATE;
  if (duration < 0.4) {
    sendJson(res, 400, { ok: false, error: '音频太短了（至少 0.4 秒）' });
    return;
  }
  if (duration > 180) {
    sendJson(res, 400, { ok: false, error: '音频太长了，先控制在 3 分钟以内' });
    return;
  }

  // 文字优先用用户手填的；留空且开着 ASR 时，自动调用本地 AI-hear 的 ASR 服务转写
  let text = String(body.text ?? '').trim().slice(0, 3000);
  let asr = null;
  let asrWarning = '';
  const wantAsr = body.asr !== false;
  if (!text && wantAsr) {
    try {
      // 送 ASR 前：裁掉首尾静音、压缩过长停顿、峰值归一化（原始 samples 留给语气分析）
      const prep = prepareForAsr(samples, TARGET_RATE);
      if (prep.silent) {
        asrWarning = '这段录音几乎全是静音（没有说话声），就不送识别了。';
      } else {
        // 超时跟（处理后的）音频时长走：90 秒起步，每秒再加 3 秒（最长 10 分钟）
        const asrTimeoutMs = Math.min(600000, Math.round(90000 + prep.sec * 3000));
        const prepPcm = Buffer.from(floatsToPcm16(prep.samples).buffer);
        const r = await transcribePcm(prepPcm, { sampleRate: TARGET_RATE, timeoutMs: asrTimeoutMs });
        if (r.text) {
          // 同音字修正 + 去掉 ASR 习惯补在句尾的「。」（不是对方打的，避免误触发标点风格类判断）
          const fixed = stripAsrTrailingPeriod(applyAsrFixes(r.text.slice(0, 3000)));
          asr = { ...r, text: fixed };
          text = fixed;
        } else {
          asr = r;
          asrWarning = '没有识别出清晰的语音内容（可能是环境音、纯音乐，或说话太轻、太吵）。';
        }
      }
    } catch (err) {
      asrWarning = err.message || String(err);
    }
  }

  const result = analyzeVoiceSamples(samples, { text, fromAsr: Boolean(asr && asr.text) });
  result.asr = asr;
  result.asrWarning = asrWarning;

  const cfg = body.llm && typeof body.llm === 'object' ? body.llm : null;
  const out = await processVoiceWithLLM(samples, result, cfg);
  sendJson(res, 200, { ok: true, result: out.result, llmError: out.llmError });
}

async function handleAnalyzeChat(req, res) {
  const body = await readBody(req, MAX_CHAT_BODY);
  const raw = String(body.raw ?? '').trim();
  if (!raw) {
    sendJson(res, 400, { ok: false, error: '请先粘贴聊天记录' });
    return;
  }

  const parsed = parseChat(raw);
  if (!parsed.length) {
    sendJson(res, 400, {
      ok: false,
      error: '没认出聊天格式。支持：①「昵称 2024-05-01 21:03:12」下一行写内容；②「2024-05-01 21:03:12 昵称(123456)」；③「[21:03] 昵称：内容」；④「昵称：内容」',
    });
    return;
  }
  if (parsed.length > MAX_CHAT_MESSAGES) {
    sendJson(res, 400, {
      ok: false,
      error: `聊天记录有 ${parsed.length} 条，先控制在 ${MAX_CHAT_MESSAGES} 条以内（可以截取最要紧的一段）`,
    });
    return;
  }

  const cfg = body.llm && typeof body.llm === 'object' ? body.llm : null;
  const out = await analyzeChatFull(raw, cfg);
  sendJson(res, 200, { ok: true, result: out.result });
}

// ── 浏览器内 Whisper 的模型文件代理 ──────────────────────────────────
// 浏览器直连 hf-mirror 拉权重会被 CORS 拦（文件会 302 到 cas-bridge.xethub.hf.co，那一步不带 CORS 头），
// 所以页面同源走 /api/hf/<repo>/<path>：Node 这里去 hf-mirror 取（可跟随重定向），顺手缓存到 data/models/。
// 只放行 transformers.js 用的 ONNX Whisper 仓库，路径字符白名单，避免变成任意地址代理。
const HF_MODEL_ALLOW = /^(?:onnx-community|Xenova)\/whisper-(?:tiny|base|small)\/[A-Za-z0-9_./-]+$/;

async function handleHfModel(res, relPath) {
  let rel = relPath;
  try {
    rel = decodeURIComponent(relPath);
  } catch {
    /* 保持原样 */
  }
  if (!HF_MODEL_ALLOW.test(rel) || rel.includes('..')) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const cachePath = path.normalize(path.join(MODEL_CACHE_DIR, rel));
  if (!cachePath.startsWith(MODEL_CACHE_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  // 1) 本地缓存命中
  try {
    const data = await readFile(cachePath);
    const type = rel.endsWith('.json') ? 'application/json; charset=utf-8' : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400' });
    res.end(data);
    return;
  } catch {
    /* 未缓存，去上游取 */
  }

  // 2) 上游 hf-mirror（Node fetch 会跟随 302 到 cas-bridge，不受浏览器 CORS 限制）
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 600000);
  try {
    const upstream = await fetch(`https://hf-mirror.com/${rel}`, {
      signal: controller.signal,
      headers: { 'User-Agent': 'human-hear' },
    });
    if (!upstream.ok) {
      res.writeHead(upstream.status === 404 ? 404 : 502, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`上游返回 ${upstream.status}`);
      return;
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    try {
      await mkdir(path.dirname(cachePath), { recursive: true });
      await writeFile(cachePath, buf);
    } catch {
      /* 缓存写失败不影响本次返回 */
    }
    const type = rel.endsWith('.json') ? 'application/json; charset=utf-8' : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400' });
    res.end(buf);
  } catch (err) {
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: '模型下载失败：' + (err.message || String(err)) }));
  } finally {
    clearTimeout(timer);
  }
}

// 本机 ASR 代理：给浏览器页（以及纯静态模式下的备用链路）调用 8790 的 Whisper
async function handleAsr(req, res) {
  const body = await readBody(req, MAX_VOICE_BODY);
  const b64 = typeof body.audio === 'string' ? body.audio : '';
  if (!b64) {
    sendJson(res, 400, { ok: false, error: '缺少音频数据' });
    return;
  }
  let pcmBuf;
  try {
    pcmBuf = Buffer.from(b64, 'base64');
  } catch {
    sendJson(res, 400, { ok: false, error: '音频数据不是合法的 base64' });
    return;
  }
  const duration = Math.floor(pcmBuf.length / 2) / TARGET_RATE;
  if (duration < 0.4) {
    sendJson(res, 400, { ok: false, error: '音频太短了（至少 0.4 秒）' });
    return;
  }
  if (duration > 180) {
    sendJson(res, 400, { ok: false, error: '音频太长了，先控制在 3 分钟以内' });
    return;
  }
  try {
    // 优先 8790（large-v3-turbo）；没开就用本机 sherpa-onnx + SenseVoice（与 App 同款模型）
    const base = await asrStatus();
    if (!base.ok) {
      const sv = sherpaStatus();
      if (sv.sensevoice.ok) {
        const r = senseVoiceTranscribe(pcmBufToFloat(pcmBuf));
        sendJson(res, 200, { ok: true, asr: r });
        return;
      }
      throw new Error(base.error || sv.sensevoice.error || '本机 ASR 未就绪');
    }
    const timeoutMs = Math.min(600000, Math.round(90000 + duration * 3000));
    const r = await transcribePcm(pcmBuf, { sampleRate: TARGET_RATE, timeoutMs });
    sendJson(res, 200, { ok: true, asr: r });
  } catch (err) {
    sendJson(res, 200, { ok: false, error: err.message || String(err) });
  }
}

// ASR 状态聚合：8790 优先，退回本机 sherpa-onnx SenseVoice；附带说话人分离是否可用
async function handleAsrStatus(res) {
  const base = await asrStatus();
  const sv = sherpaStatus();
  const localOk = sv.sensevoice.ok;
  const ok = Boolean(base.ok || localOk);
  sendJson(res, 200, {
    ok: true,
    asr: {
      ok,
      backend: base.ok ? base.backend || 'whisper' : localOk ? 'sherpa-onnx' : base.backend || '',
      model: base.ok ? base.model || '' : localOk ? sv.sensevoice.model : '',
      error: ok ? undefined : base.error || sv.sensevoice.error || '本机 ASR 未就绪',
      source: base.ok ? 'whisper-8790' : localOk ? 'sensevoice-local' : '',
    },
    diarization: sv.diarization,
    // 服务端本机 sherpa-onnx 的运行时信息（与 sherpaStatus() 一致；native = 多线程原生包，wasm = 单线程兜底）
    runtime: sv.runtime,
    package: sv.package,
    threads: sv.threads,
    sensevoice: sv.sensevoice,
  });
}

// 多人对话录音：说话人分离 + 逐段转写 + 每位说话人的语气/规则卡（有 LLM 再精修）+ 整体互动概览（LLM）
async function handleDiarize(req, res) {
  const body = await readBody(req, MAX_VOICE_BODY);
  const b64 = typeof body.audio === 'string' ? body.audio : '';
  if (!b64) {
    sendJson(res, 400, { ok: false, error: '缺少音频数据' });
    return;
  }
  let pcmBuf;
  try {
    pcmBuf = Buffer.from(b64, 'base64');
  } catch {
    sendJson(res, 400, { ok: false, error: '音频数据不是合法的 base64' });
    return;
  }
  const samples = pcmBufToFloat(pcmBuf);
  const duration = samples.length / TARGET_RATE;
  if (duration < 1.5) {
    sendJson(res, 400, { ok: false, error: '多人对话录音太短了（至少 1.5 秒）' });
    return;
  }
  if (duration > 180) {
    sendJson(res, 400, { ok: false, error: '音频太长了，先控制在 3 分钟以内' });
    return;
  }
  const st = sherpaStatus().diarization;
  if (!st.ok) {
    sendJson(res, 200, { ok: false, error: `说话人分离不可用：${st.error}` });
    return;
  }

  let diar;
  try {
    // 不传 / 传 0 → 自动判断人数（-1）；传 1–8 则按指定人数聚类
    const numSpeakers =
      Number.isInteger(body.numSpeakers) && body.numSpeakers >= 1 ? Math.min(8, body.numSpeakers) : -1;
    const threshold = typeof body.threshold === 'number' && body.threshold > 0 && body.threshold < 1 ? body.threshold : 0.5;
    diar = diarizeAndRecognize(samples, { numSpeakers, threshold });
  } catch (err) {
    sendJson(res, 200, { ok: false, error: `说话人分离失败：${err.message || err}` });
    return;
  }
  if (!diar.segments.length) {
    sendJson(res, 200, { ok: false, error: '没有识别到带文字的语音段（可能全是静音、音乐或噪声）' });
    return;
  }

  const cfg = body.llm && typeof body.llm === 'object' ? body.llm : null;
  const bySpeaker = new Map();
  for (const seg of diar.segments) {
    if (!bySpeaker.has(seg.speaker)) bySpeaker.set(seg.speaker, []);
    bySpeaker.get(seg.speaker).push(seg);
  }

  // 整体互动（LLM）与逐人精修并行发出，省一轮等待
  let overview = null;
  let overviewError = '';
  const overviewPromise = cfg
    ? chatOverview(
        diar.segments.map((s, i) => ({ i, sender: `说话人${s.speaker + 1}`, time: formatClock(s.start), text: s.text })),
        cfg
      )
        .then((o) => {
          overview = o;
        })
        .catch((err) => {
          overviewError = err.message || String(err);
        })
    : Promise.resolve();

  // 每位说话人：把他的片段拼成一条语音（最多 120 秒）单独测语气 + 规则卡；有 LLM 时并行精修
  const speakers = await Promise.all(
    [...bySpeaker.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(async ([id, segs]) => {
        const maxSamples = 120 * TARGET_RATE;
        const pieces = [];
        let total = 0;
        for (const seg of segs) {
          let a = Math.max(0, Math.floor(seg.start * TARGET_RATE));
          let b = Math.min(samples.length, Math.ceil(seg.end * TARGET_RATE));
          if (b - a < 160) continue; // 忽略 <10ms 的碎片
          if (total + (b - a) > maxSamples) {
            b = a + (maxSamples - total);
            if (b - a < 160) break;
          }
          pieces.push(samples.subarray(a, b));
          total += b - a;
        }
        const gap = Math.round(0.12 * TARGET_RATE);
        const spkSamples = new Float32Array(total + gap * Math.max(0, pieces.length - 1));
        let off = 0;
        pieces.forEach((p, i) => {
          spkSamples.set(p, off);
          off += p.length;
          if (i < pieces.length - 1) off += gap; // Float32Array 初始为 0，就是一小段静音
        });

        const text = segs.map((s) => s.text).join('');
        // 说话人的文字全部来自 ASR 转写：标点风格类规则不参与判断
        const ruleResult = analyzeVoiceSamples(spkSamples, { text, fromAsr: true });
        ruleResult.asr = { text, language: 'zh', backend: 'sherpa-onnx · SenseVoice', model: 'SenseVoice-small (int8)', segments: [], emotion: segs[0].emotion || '', event: segs[0].event || '' };
        let result = ruleResult;
        let llmError = '';
        if (cfg) {
          const out = await processVoiceWithLLM(spkSamples, ruleResult, cfg);
          result = out.result;
          llmError = out.llmError || '';
        }
        const totalSec = segs.reduce((n, s) => n + Math.max(0, s.end - s.start), 0);
        return {
          id,
          label: `说话人${id + 1}`,
          segmentCount: segs.length,
          totalSec: Number(totalSec.toFixed(2)),
          text,
          result,
          llmError,
        };
      })
  );

  // 等整体互动（与逐人精修并行发出，已经跑完了）
  await overviewPromise;

  const llmErrors = [];
  for (const s of speakers) if (s.llmError) { llmErrors.push(s.llmError); break; }
  if (overviewError) llmErrors.push(overviewError);

  sendJson(res, 200, {
    ok: true,
    result: {
      kind: 'multi',
      durationSec: diar.durationSec,
      speakerCount: diar.speakerCount,
      segmentCount: diar.segments.length,
      segments: diar.segments.map((s) => ({
        start: s.start,
        end: s.end,
        speaker: s.speaker + 1,
        text: s.text,
        emotion: s.emotion,
        event: s.event,
      })),
      speakers,
      overview,
      backend: 'sherpa-onnx · SenseVoice + pyannote + campplus',
      elapsedMs: diar.elapsedMs,
    },
    llmError: llmErrors.join('；'),
  });
}

function formatClock(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

// Int16LE PCM 字节 → Float32 采样（-1..1）
function pcmBufToFloat(buf) {
  const n = Math.floor(buf.length / 2);
  const i16 = new Int16Array(n);
  for (let i = 0; i < n; i++) i16[i] = buf.readInt16LE(i * 2);
  return pcm16ToFloat(i16);
}

// 本机 LLM 代理：浏览器页面直连模型接口会被 CORS 拦，跑在本机服务下时改走这里
async function handleLLMChat(req, res) {
  const body = await readBody(req, 512 * 1024);
  const cfg = body.llm && typeof body.llm === 'object' ? body.llm : {};
  const system = String(body.system ?? '').slice(0, 20000);
  const user = String(body.user ?? '').slice(0, 120000);
  if (!user) {
    sendJson(res, 400, { ok: false, error: '缺少 user 提示内容' });
    return;
  }
  try {
    const content = await chatCompletion(cfg, system, user, {
      temperature: typeof body.temperature === 'number' ? body.temperature : 0.3,
      timeoutMs: Math.min(180000, Math.max(5000, Number(body.timeoutMs) || 60000)),
      maxTokens: Number.isFinite(body.maxTokens) ? body.maxTokens : undefined,
    });
    sendJson(res, 200, { ok: true, content });
  } catch (err) {
    sendJson(res, 200, { ok: false, error: err.message || String(err) });
  }
}

async function handleTestLLM(req, res) {
  const body = await readBody(req);
  const cfg = body.llm && typeof body.llm === 'object' ? body.llm : {};
  try {
    const info = await testLLM(cfg);
    sendJson(res, 200, { ok: true, ...info });
  } catch (err) {
    sendJson(res, 200, { ok: false, error: err.message || String(err) });
  }
}

// ── 来源校验 ──────────────────────────────────────────────────────────
// 1) Host 白名单：只认 loopback（127.0.0.1 / localhost / [::1]）和实际绑定的地址。
//    DNS rebinding（Host: evil.example）在入口就被 403，根本进不到路由。
//    确需经由受信反代 / Tailscale 访问时，用环境变量 ALLOWED_HOSTS 显式追加（逗号分隔）。
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);
const ALLOWED_HOSTNAMES = new Set(LOOPBACK_HOSTNAMES);
if (HOST && HOST !== '0.0.0.0' && HOST !== '::') ALLOWED_HOSTNAMES.add(HOST.toLowerCase());
for (const item of String(process.env.ALLOWED_HOSTS || '').split(',')) {
  const name = item.trim().toLowerCase();
  if (name) ALLOWED_HOSTNAMES.add(name);
}

/** 解析 Host 头（支持 [::1]:5183 形式），格式不对返回 null */
function parseHostHeader(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return null;
  let m = raw.match(/^(\[[0-9a-f:.]+\])(?::(\d+))?$/i);
  if (m) return { hostname: m[1], port: m[2] ? Number(m[2]) : null };
  if (raw.includes('[') || raw.includes(']')) return null;
  m = raw.match(/^([a-z0-9.-]+)(?::(\d+))?$/);
  if (!m) return null;
  return { hostname: m[1], port: m[2] ? Number(m[2]) : null };
}

/**
 * 2) 同源校验（按完整 origin）：带了 Origin 就必须和 Host 同主机名、同端口（scheme 默认端口也要对上），
 *    且 loopback 只接受 http。没有 Origin 的请求（curl、同页导航）交给 Host 白名单把关。
 */
function isSameOriginRequest(req, hostInfo) {
  const origin = req.headers.origin;
  if (!origin) return true;
  let o;
  try {
    o = new URL(origin);
  } catch {
    return false; // Origin: null 或非法值
  }
  if (o.protocol !== 'http:' && o.protocol !== 'https:') return false;
  const originHost = o.hostname.toLowerCase();
  if (originHost !== hostInfo.hostname) return false;
  const originPort = o.port ? Number(o.port) : o.protocol === 'https:' ? 443 : 80;
  const hostPort = hostInfo.port ?? (o.protocol === 'https:' ? 443 : 80);
  if (originPort !== hostPort) return false;
  // 本机服务只跑 http；只有非 loopback 的放行主机（受信反代 / Tailscale）才接受 https
  if (LOOPBACK_HOSTNAMES.has(originHost) && o.protocol !== 'http:') return false;
  return true;
}

const server = http.createServer(async (req, res) => {
  try {
    // 同源隔离（COOP/COEP）：让浏览器内 Whisper 能用 SharedArrayBuffer 开 ORT wasm 多线程；
    // 页面在服务端模式下只访问同源资源（模型走 /api/hf、LLM 走 /api/llm-chat），不会被 require-corp 拦
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const hostInfo = parseHostHeader(req.headers.host);
    if (!hostInfo || !ALLOWED_HOSTNAMES.has(hostInfo.hostname)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden: host not allowed' });
      return;
    }
    const url = new URL(req.url, `http://${req.headers.host}`);
    const pathname = url.pathname;

    if (pathname.startsWith('/api/')) {
      if (!isSameOriginRequest(req, hostInfo)) {
        sendJson(res, 403, { ok: false, error: 'Forbidden: cross-origin request' });
        return;
      }
      // 拒绝 text/plain 这类"简单请求"：跨站页面无法靠它绕过预检来盲打本机接口
      if (req.method === 'POST' && !/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) {
        sendJson(res, 415, { ok: false, error: 'Content-Type 必须是 application/json' });
        return;
      }
    }
    if (req.method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, { ok: true, name: 'human-hear', version: VERSION, frontend: 'local' });
      return;
    }
    if (req.method === 'GET' && pathname === '/api/asr-status') {
      await handleAsrStatus(res);
      return;
    }
    if (req.method === 'POST' && pathname === '/api/analyze') {
      await handleAnalyze(req, res);
      return;
    }
    if (req.method === 'POST' && pathname === '/api/analyze-voice') {
      await handleAnalyzeVoice(req, res);
      return;
    }
    if (req.method === 'POST' && pathname === '/api/analyze-chat') {
      await handleAnalyzeChat(req, res);
      return;
    }
    if (req.method === 'POST' && pathname === '/api/asr') {
      await handleAsr(req, res);
      return;
    }
    if (req.method === 'POST' && pathname === '/api/diarize') {
      await handleDiarize(req, res);
      return;
    }
    if (req.method === 'POST' && pathname === '/api/llm-chat') {
      await handleLLMChat(req, res);
      return;
    }
    if (req.method === 'POST' && pathname === '/api/test-llm') {
      await handleTestLLM(req, res);
      return;
    }
    if (req.method === 'GET' && pathname.startsWith('/api/hf/')) {
      await handleHfModel(res, pathname.slice('/api/hf/'.length));
      return;
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      // 浏览器直接 import 的分析内核（只放行 .mjs）
      if (pathname.startsWith('/lib/')) {
        await serveFrom(LIB_DIR, res, pathname.slice('/lib/'.length), new Set(['.mjs']));
        return;
      }
      // 可选本地依赖（浏览器端 Whisper）：transformers.js 的 dist 与 onnxruntime-web 的 wasm
      if (pathname.startsWith('/vendor/transformers/')) {
        await serveFrom(
          path.join(NODE_MODULES_DIR, '@huggingface', 'transformers', 'dist'),
          res,
          pathname.slice('/vendor/transformers/'.length),
          new Set(['.js', '.mjs', '.json', '.wasm'])
        );
        return;
      }
      if (pathname.startsWith('/vendor/ort/')) {
        await serveFrom(
          path.join(NODE_MODULES_DIR, 'onnxruntime-web', 'dist'),
          res,
          pathname.slice('/vendor/ort/'.length),
          new Set(['.js', '.mjs', '.wasm'])
        );
        return;
      }
      let rel = pathname;
      if (rel === '/' || rel === '') rel = '/index.html';
      await serveFrom(PUBLIC_DIR, res, rel, null);
      return;
    }
    sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err.message || String(err) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`human-hear 已启动：http://${HOST}:${PORT}`);
});
