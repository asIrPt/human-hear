import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeText, composeResult } from './lib/rules.mjs';
import { analyzeWithLLM, mergeResults, testLLM } from './lib/llm.mjs';
import { TARGET_RATE, extractFrames, pcm16ToFloat, buildProsody, prosodyToCues } from './lib/prosody.mjs';
import { transcribePcm, asrStatus } from './lib/asr.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT) || 5183;
const HOST = process.env.HOST || '127.0.0.1';
const MAX_BODY = 256 * 1024;
// 语音：16k 单声道 Int16，3 分钟约 5.8MB，base64 后约 7.7MB
const MAX_VOICE_BODY = 14 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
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

async function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  try {
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error('not a file');
    const data = await readFile(filePath);
    const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
  }
}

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

  const rules = analyzeText(text);
  const cfg = body.llm && typeof body.llm === 'object' ? body.llm : null;
  const useLLM = Boolean(cfg && cfg.apiKey && cfg.baseUrl && cfg.model);

  if (!useLLM) {
    sendJson(res, 200, { ok: true, result: rules, llmError: '' });
    return;
  }

  try {
    const llm = await analyzeWithLLM(text, rules, cfg);
    const merged = mergeResults(rules, llm);
    sendJson(res, 200, { ok: true, result: merged, llmError: '' });
  } catch (err) {
    // LLM 失败不影响本地规则结果，附带失败原因
    sendJson(res, 200, { ok: true, result: rules, llmError: err.message || String(err) });
  }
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

  // 文字优先用用户手填的；留空且开着 ASR 时，自动调用本地 ASR 转写
  let text = String(body.text ?? '').trim().slice(0, 3000);
  let asr = null;
  let asrWarning = '';
  const wantAsr = body.asr !== false;
  if (!text && wantAsr) {
    try {
      // 超时跟音频时长走：90 秒起步，每秒音频再加 3 秒（最长 10 分钟），避免长一点的语音还没转完就先超时
      const asrTimeoutMs = Math.min(600000, Math.round(90000 + duration * 3000));
      const r = await transcribePcm(pcmBuf, { sampleRate: TARGET_RATE, timeoutMs: asrTimeoutMs });
      asr = r;
      if (r.text) text = r.text.slice(0, 3000);
      else asrWarning = '没有识别出清晰的语音内容（可能是环境音、纯音乐，或说话太轻、太吵）。';
    } catch (err) {
      asrWarning = err.message || String(err);
    }
  }

  const analysis = extractFrames(samples, TARGET_RATE);
  const { text: prosodyDesc, prosody } = buildProsody(analysis, { text });
  const toneCues = prosodyToCues(prosody);
  const textResult = text ? analyzeText(text) : null;

  const result = composeResult({
    text,
    cues: [...(textResult ? textResult.cues : []), ...toneCues],
    softeners: textResult ? textResult.softeners : [],
    prosody,
  });
  result.prosodyText = prosodyDesc;
  result.asr = asr;
  result.asrWarning = asrWarning;

  if (!prosody.hasVoice) {
    result.level = 'low';
    result.verdictText = '未检测到清晰语音';
    result.summary = '没有检测到清晰的说话声（可能是环境音、纯音乐，或录音音量太低）。';
    result.subtexts = [];
    result.reply = '';
  }

  const cfg = body.llm && typeof body.llm === 'object' ? body.llm : null;
  const useLLM = Boolean(cfg && cfg.apiKey && cfg.baseUrl && cfg.model);
  if (!useLLM) {
    sendJson(res, 200, { ok: true, result, llmError: '' });
    return;
  }

  try {
    const llm = await analyzeWithLLM(text, result, cfg);
    sendJson(res, 200, { ok: true, result: mergeResults(result, llm), llmError: '' });
  } catch (err) {
    sendJson(res, 200, { ok: true, result, llmError: err.message || String(err) });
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

// 只接受同源页面或本机脚本发来的 API 请求：带了 Origin 头就必须与 Host 同主机名。
// 挡住「恶意网页在浏览器里偷偷 POST 127.0.0.1」和 DNS rebinding；curl 等不带 Origin 的本地脚本不受影响。
function isSameOriginRequest(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const originHost = new URL(origin).hostname.toLowerCase();
    const reqHost = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
    return originHost === reqHost;
  } catch {
    return false; // Origin: null 等
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  const pathname = url.pathname;

  try {
    if (pathname.startsWith('/api/')) {
      if (!isSameOriginRequest(req)) {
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
      sendJson(res, 200, { ok: true, name: 'human-hear', version: '0.3.0' });
      return;
    }
    if (req.method === 'GET' && pathname === '/api/asr-status') {
      sendJson(res, 200, { ok: true, asr: await asrStatus() });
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
    if (req.method === 'POST' && pathname === '/api/test-llm') {
      await handleTestLLM(req, res);
      return;
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      await serveStatic(req, res, pathname);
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
