import {
  analyzeTextFull,
  analyzeVoiceSamples,
  processVoiceWithLLM,
  analyzeChatFull,
  parseChat,
  MAX_CHAT_MESSAGES,
} from '/lib/pipeline.mjs';
import { setLLMTransport, testLLM, chatOverview } from '/lib/llm.mjs';
import { prepareForAsr } from '/lib/audio-prep.mjs';
import { applyAsrFixes, stripAsrTrailingPeriod } from '/lib/asr-fix.mjs';
import { transcribeInBrowser, isBrowserAsrLoaded } from '/asr-browser.mjs';

(() => {
  const $ = (id) => document.getElementById(id);

  const voiceText = $('voiceText');
  const charCount = $('charCount');
  const analyzeBtn = $('analyzeBtn');
  const clearBtn = $('clearBtn');
  const resultSection = $('resultSection');
  const enginePill = $('enginePill');
  const historyList = $('historyList');
  const historyEmpty = $('historyEmpty');

  const dropZone = $('dropZone');
  const audioFile = $('audioFile');
  const audioPreview = $('audioPreview');
  const dzTitle = $('dzTitle');
  const dzSub = $('dzSub');
  const recordBtn = $('recordBtn');
  const recordLabel = $('recordLabel');
  const sysRecordBtn = $('sysRecordBtn');
  const sysRecordLabel = $('sysRecordLabel');
  const singlePane = $('singlePane');
  const chatPane = $('chatPane');
  const chatInput = $('chatInput');
  const panelTitle = $('panelTitle');
  const inputHint = $('inputHint');
  const asrToggle = $('asrToggle');
  const asrStatus = $('asrStatus');
  const multiToggle = $('multiToggle');
  const multiStatus = $('multiStatus');

  const dialog = $('settingsDialog');
  const settingsForm = $('settingsForm');
  const setBaseUrl = $('setBaseUrl');
  const setApiKey = $('setApiKey');
  const setModel = $('setModel');
  const settingsStatus = $('settingsStatus');
  const testLLMBtn = $('testLLMBtn');
  const clearLLMBtn = $('clearLLMBtn');

  const LLM_KEY = 'human-hear.llm';
  const HISTORY_KEY = 'human-hear.history';
  const HISTORY_MAX = 12;
  const VOICE_RATE = 16000;
  const VOICE_MAX_SEC = 180;

  const LIKELIHOOD_TEXT = { high: '较可能', medium: '有可能', low: '弱可能' };

  let llmConfig = loadLLM();
  let history = loadHistory();
  let busy = false;
  let inputMode = 'single'; // 'single' 单句/语音 | 'chat' 聊天记录
  let serverMode = false; // 页面是否挂在 Node 服务下（有 /api/health，可借本机 LLM / ASR 代理）
  let serverAsrReady = false; // 本机 8790 ASR 是否就绪

  const CHAT_SAMPLE = `张三 2024-05-01 21:03:12
改天再说吧，最近有点忙。

李四 2024-05-01 21:04:02
行吧，随便你。

张三 2024-05-01 21:04:40
呵呵，厉害了。

李四 2024-05-01 21:05:10
你总是这样，每次都把事拖着。

王五 2024-05-01 21:06:00
要不我来定个时间？大家有空吗？

李四 2024-05-01 21:06:25
随便。

王五 2024-05-01 21:06:40
@李四 你别生气，张三可能最近确实忙。

张三 2024-05-01 21:07:15
没事，我无所谓。你们定吧。

李四 2024-05-01 21:08:00
算了，当我没说。

王五 2024-05-01 21:08:30
别啊，说清楚就好了。

张三 2024-05-01 21:09:10
真的没事，你忙吧。

李四 2024-05-01 21:10:00
好。`;

  // 语音代次：清空/换文件时 +1；还在解码或刚停下的旧录音发现代次变了就丢弃，不再弹回输入框
  let voiceEpoch = 0;

  // 语音状态
  const voice = {
    samples: null,     // 16k 单声道 Float32Array：语气分析直接用，ASR 也用它
    duration: 0,
    name: '',
    previewUrl: '',
    recorder: null,
    chunks: [],
    timer: null,
    startedAt: 0,
    stream: null,
    // 系统音（getDisplayMedia）独立一套，避免和麦克风录音互相干扰
    sysRecorder: null,
    sysChunks: [],
    sysTimer: null,
    sysStartedAt: 0,
    sysStream: null,
    // App 原生系统音录制（Android MediaProjection + AudioPlaybackCapture）
    nativeSysRecording: false,
    nativeSysEpoch: 0,
    nativeSysStartedAt: 0,
  };

  function isNativeApp() {
    return Boolean(window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform());
  }

  function getSystemAudioPlugin() {
    try {
      return (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.SystemAudio) || null;
    } catch {
      return null;
    }
  }

  function getSenseVoicePlugin() {
    try {
      return (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.SenseVoice) || null;
    } catch {
      return null;
    }
  }

  function stripAsrTag(s) {
    return String(s || '').replace(/[<|>]/g, '').trim();
  }

  // 站点自己带了打包的 whisper-base（dist/models/onnx-community/whisper-base/）时优先同源加载，完全离线、不依赖 hf-mirror；
  // 没带再走 /api/hf 代理或 hf-mirror 下载。
  async function probeLocalWhisper() {
    try {
      const r = await fetch(`${location.origin}/models/onnx-community/whisper-base/config.json`, { method: 'HEAD' });
      return r.ok;
    } catch {
      return false;
    }
  }

  // ── 存取配置 ────────────────────────────────────────────────
  function loadLLM() {
    try {
      const raw = localStorage.getItem(LLM_KEY);
      if (!raw) return { baseUrl: '', apiKey: '', model: '' };
      const obj = JSON.parse(raw);
      return {
        baseUrl: String(obj.baseUrl || ''),
        apiKey: String(obj.apiKey || ''),
        model: String(obj.model || ''),
      };
    } catch {
      return { baseUrl: '', apiKey: '', model: '' };
    }
  }

  function hasLLM() {
    return Boolean(llmConfig.baseUrl.trim() && llmConfig.apiKey.trim() && llmConfig.model.trim());
  }

  function refreshEnginePill() {
    if (hasLLM()) {
      enginePill.textContent = `规则 + ${llmConfig.model.trim()}`;
      enginePill.classList.add('on');
    } else {
      enginePill.textContent = '本地规则';
      enginePill.classList.remove('on');
    }
  }

  function loadHistory() {
    try {
      const raw = localStorage.getItem(HISTORY_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }

  function saveHistory() {
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(0, HISTORY_MAX)));
    } catch {}
  }

  // ── 小工具 ──────────────────────────────────────────────────
  function escapeHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function updateCount() {
    const len = [...(inputMode === 'chat' ? chatInput.value : voiceText.value).trim()].length;
    charCount.textContent = `${len} 字`;
  }

  function baseActionLabel() {
    return inputMode === 'chat' ? '分析聊天' : '听一听';
  }

  function setBusy(v) {
    busy = v;
    analyzeBtn.disabled = v;
    analyzeBtn.classList.toggle('loading', v);
    analyzeBtn.querySelector('.spinner').hidden = !v;
    analyzeBtn.querySelector('.btn-label').textContent = v
      ? inputMode === 'chat'
        ? '正在分析…'
        : '正在听…'
      : baseActionLabel();
  }

  function setInputMode(next) {
    inputMode = next;
    document.querySelectorAll('.seg').forEach((b) => b.classList.toggle('active', b.dataset.input === inputMode));
    singlePane.hidden = inputMode !== 'single';
    chatPane.hidden = inputMode !== 'chat';
    panelTitle.textContent = inputMode === 'chat' ? '把聊天记录贴进来' : '把 TA 的话放进来';
    inputHint.textContent =
      inputMode === 'chat'
        ? '最多 200 条 · 先本地规则逐条看，配置了 LLM 再挑重点精判并生成概览 · 结果只是提示卡，不是定论'
        : '有语音就听语气，只有文字就看字面之外 · 结果只是一张提示卡，不是定论';
    if (inputMode === 'chat') {
      // 切到聊天模式时把还在进行的录音停掉并作废，别在后台继续录
      if (voice.recorder && voice.recorder.state !== 'inactive') stopRecording();
      if (voice.sysRecorder && voice.sysRecorder.state !== 'inactive') stopSystemRecording();
      voiceEpoch += 1;
    }
    if (!busy) analyzeBtn.querySelector('.btn-label').textContent = baseActionLabel();
    updateCount();
  }

  function timeLabel(ts) {
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  // ── 语音：解码 / 编码 / 选择 ────────────────────────────────
  async function decodeBlobToMono16k(blob) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    let buf;
    try {
      const arrayBuffer = await blob.arrayBuffer();
      buf = await new Promise((resolve, reject) => {
        // 老式回调签名与新式 Promise 签名都兼容
        let settled = false;
        try {
          const maybe = ctx.decodeAudioData(arrayBuffer, (b) => {
            settled = true;
            resolve(b);
          }, (e) => {
            if (!settled) reject(e || new Error('decode failed'));
          });
          if (maybe && typeof maybe.then === 'function') {
            maybe.then((b) => { if (!settled) { settled = true; resolve(b); } }).catch((e) => { if (!settled) reject(e); });
          }
        } catch (e) {
          reject(e);
        }
      });
    } finally {
      try { ctx.close && ctx.close(); } catch {}
    }

    const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const length = Math.max(1, Math.ceil(buf.duration * VOICE_RATE));
    const offline = new Offline(1, length, VOICE_RATE);
    const src = offline.createBufferSource();
    src.buffer = buf;
    src.connect(offline.destination);
    src.start(0);
    const rendered = await offline.startRendering();
    return { samples: rendered.getChannelData(0), duration: buf.duration };
  }

  function encodePcm16Bytes(samples) {
    const n = samples.length;
    const bytes = new Uint8Array(n * 2);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < n; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return bytes;
  }

  function encodePcm16Base64(samples) {
    const bytes = encodePcm16Bytes(samples);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  // Float32 采样 → 可直接给 <audio> 播放的 WAV Blob（16k 单声道 16bit），时长由样本数精确决定。
  // 试听统一走它而不是 MediaRecorder 的 webm blob：webm 容器没写时长元数据，手机 WebView / Chrome
  // 的原生播放器会显示错误时长（2.3 秒的录音显示成 0:50 这种）。
  function samplesToWavBlob(samples, sampleRate = 16000) {
    const pcm = encodePcm16Bytes(samples);
    const header = new ArrayBuffer(44);
    const dv = new DataView(header);
    const w = (o, s) => {
      for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i));
    };
    w(0, 'RIFF');
    dv.setUint32(4, 36 + pcm.length, true);
    w(8, 'WAVE');
    w(12, 'fmt ');
    dv.setUint32(16, 16, true);
    dv.setUint16(20, 1, true);
    dv.setUint16(22, 1, true);
    dv.setUint32(24, sampleRate, true);
    dv.setUint32(28, sampleRate * 2, true);
    dv.setUint16(32, 2, true);
    dv.setUint16(34, 16, true);
    w(36, 'data');
    dv.setUint32(40, pcm.length, true);
    return new Blob([header, pcm], { type: 'audio/wav' });
  }

  // base64(Int16LE mono 16k) → Float32Array(-1..1)
  function base64Pcm16ToFloats(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const n = Math.floor(bytes.length / 2);
    const i16 = new Int16Array(bytes.buffer, 0, n);
    const f = new Float32Array(n);
    for (let i = 0; i < n; i++) f[i] = i16[i] / 32768;
    return f;
  }

  // base64(Int16LE mono) → 可直接给 <audio> 播放的 wav Blob（用于录完后的预览）
  function pcm16ToWavBlob(b64, sampleRate = 16000) {
    const bin = atob(b64);
    const pcm = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) pcm[i] = bin.charCodeAt(i);
    const header = new ArrayBuffer(44);
    const dv = new DataView(header);
    const w = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); dv.setUint32(4, 36 + pcm.length, true); w(8, 'WAVE'); w(12, 'fmt ');
    dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, sampleRate, true); dv.setUint32(28, sampleRate * 2, true);
    dv.setUint16(32, 2, true); dv.setUint16(34, 16, true); w(36, 'data'); dv.setUint32(40, pcm.length, true);
    return new Blob([header, pcm], { type: 'audio/wav' });
  }

  // 解码结果就绪后统一落到输入区（文件、浏览器录音、App 原生系统音录音共用）
  function applyDecodedVoice(samples, duration, name, blob) {
    voice.samples = samples;
    voice.duration = duration;
    voice.name = name || '语音';

    if (voice.previewUrl) URL.revokeObjectURL(voice.previewUrl);
    // 试听源统一用解码后的 16k 样本重新封成 WAV：播放器显示的时长 = 实际录音时长（2.3 秒就是 0:02），
    // 不再用录音/上传时那个时长不可靠的 blob
    const previewBlob = samples && samples.length ? samplesToWavBlob(samples, 16000) : blob;
    voice.previewUrl = URL.createObjectURL(previewBlob);
    audioPreview.src = voice.previewUrl;
    audioPreview.hidden = false;

    dropZone.classList.remove('busy', 'error');
    dropZone.classList.add('has-file');
    dzTitle.textContent = voice.name;
    dzSub.textContent = `${duration.toFixed(1)} 秒 · 已就绪，点「听一听」开始分析；换一段可再点这里`;
  }

  function resetVoice(msg = '') {
    voiceEpoch += 1;
    if (voice.previewUrl) {
      URL.revokeObjectURL(voice.previewUrl);
      voice.previewUrl = '';
    }
    voice.samples = null;
    voice.duration = 0;
    voice.name = '';
    audioFile.value = '';
    audioPreview.hidden = true;
    audioPreview.removeAttribute('src');
    dropZone.classList.remove('has-file', 'error', 'busy');
    dzTitle.textContent = '点这里选一段语音，或把文件拖进来';
    dzSub.textContent = '支持 mp3 / wav / m4a / ogg / webm 等 · 3 分钟以内 · 只在本机分析，不上传';
    if (msg) {
      dropZone.classList.add('error');
      dzTitle.textContent = msg;
    }
  }

  async function handleAudioBlob(blob, name) {
    if (!blob || !blob.size) return;
    // 录音途中选了别的文件/重新上传：先把还在录的停掉，并让它的 onstop 回调作废
    if (voice.recorder && voice.recorder.state !== 'inactive') stopRecording();
    if (voice.sysRecorder && voice.sysRecorder.state !== 'inactive') stopSystemRecording();
    voiceEpoch += 1;
    const epoch = voiceEpoch;
    dropZone.classList.remove('error');
    dropZone.classList.add('busy');
    dzTitle.textContent = '正在解码音频…';
    dzSub.textContent = name || '';
    try {
      const { samples, duration } = await decodeBlobToMono16k(blob);
      // 解码期间被清空（或换了别的音频）：丢弃这次结果
      if (epoch !== voiceEpoch) return;
      if (duration < 0.4) throw new Error('音频太短了（至少 0.4 秒）');
      if (duration > VOICE_MAX_SEC) throw new Error(`音频太长了（${Math.round(duration)} 秒，先控制在 3 分钟以内）`);

      applyDecodedVoice(samples, duration, name || '语音', blob);
    } catch (err) {
      if (epoch !== voiceEpoch) return;
      resetVoice('这段音频没能解码');
      dzSub.textContent = `${err.message || err} · 试试 mp3 / wav / m4a，或换一段更短的`;
    }
  }

  // ── 语音：录音（仅 localhost / https 可用）────────────────────
  function canRecord() {
    return Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder);
  }

  function showRecordError(title, sub) {
    dropZone.classList.remove('error');
    void dropZone.offsetWidth;
    dropZone.classList.add('error');
    dzTitle.textContent = title;
    dzSub.textContent = sub;
  }

  async function startRecording() {
    // 浏览器只在"安全上下文"里给麦克风权限：https 或 http://127.0.0.1 / localhost
    if (!window.isSecureContext) {
      showRecordError(
        '当前地址不是安全页面，浏览器禁止使用麦克风',
        `现在是 ${location.origin}。请在本机用 http://127.0.0.1:5183 打开，或改用 https 地址；也可以直接上传录音文件`
      );
      return;
    }
    if (!canRecord()) {
      showRecordError('当前浏览器不支持录音', '请换 Chrome / Edge，或直接上传录音文件');
      return;
    }
    if (voice.sysRecorder && voice.sysRecorder.state !== 'inactive') stopSystemRecording();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      dropZone.classList.remove('error');
      voice.stream = stream;
      const chunks = [];
      const epoch = voiceEpoch;
      const recorder = new MediaRecorder(stream);
      voice.recorder = recorder;
      voice.chunks = chunks;
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size) chunks.push(e.data);
      };
      recorder.onstop = () => {
        stopTracks();
        // 录音途中点了「清空」：resetVoice 已经让代次 +1，这段回放丢弃
        if (epoch !== voiceEpoch) return;
        const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
        handleAudioBlob(blob, '刚刚的录音');
      };
      recorder.start();
      voice.startedAt = Date.now();
      recordBtn.classList.add('recording');
      recordLabel.textContent = '停止录音 0:00';
      voice.timer = setInterval(() => {
        const sec = Math.floor((Date.now() - voice.startedAt) / 1000);
        recordLabel.textContent = `停止录音 ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
        // 到 3 分钟自动停
        if (sec >= VOICE_MAX_SEC) stopRecording();
      }, 250);
    } catch (err) {
      const name = (err && err.name) || '';
      const table = {
        NotAllowedError: [
          '麦克风权限被拒绝',
          '点地址栏左侧的图标把麦克风改成「允许」；若根本没有弹窗，去系统「隐私和安全性 → 麦克风」确认已允许浏览器/桌面应用访问麦克风',
        ],
        PermissionDeniedError: [
          '麦克风权限被拒绝',
          '点地址栏左侧的图标允许麦克风，或检查系统麦克风隐私设置',
        ],
        NotFoundError: ['没有找到麦克风设备', '检查麦克风是否接好、是否在系统声音设置里被禁用'],
        DevicesNotFoundError: ['没有找到麦克风设备', '检查麦克风是否接好、是否在系统声音设置里被禁用'],
        NotReadableError: ['麦克风被占用或无法读取', '关掉正在用麦克风的程序（会议、录音、语音通话软件）再试'],
        TrackStartError: ['麦克风被占用或无法读取', '关掉正在用麦克风的程序再试'],
        SecurityError: ['浏览器出于安全原因拒绝了麦克风', '请在本机用 http://127.0.0.1:5183 打开，或改用 https 地址'],
        AbortError: ['麦克风启动失败', '稍后再试一次，或换一个麦克风'],
      };
      const hit = table[name] || ['没能打开麦克风', `${name || 'Error'}：${(err && err.message) || err}`];
      showRecordError(hit[0], `${hit[1]}。也可以直接上传录音文件。`);
    }
  }

  function stopTracks() {
    if (voice.stream) {
      voice.stream.getTracks().forEach((t) => t.stop());
      voice.stream = null;
    }
  }

  function stopRecording() {
    if (voice.recorder && voice.recorder.state !== 'inactive') {
      try { voice.recorder.stop(); } catch {}
    }
    clearInterval(voice.timer);
    voice.timer = null;
    recordBtn.classList.remove('recording');
    recordLabel.textContent = '录一段';
  }

  // ── 语音：录系统音（getDisplayMedia 抓系统输出，仅 Chromium 桌面）──────────
  function canSystemRecord() {
    return Boolean(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia && window.MediaRecorder);
  }

  function stopSystemTracks() {
    if (voice.sysStream) {
      voice.sysStream.getTracks().forEach((t) => {
        try { t.stop(); } catch {}
      });
      voice.sysStream = null;
    }
  }

  function stopSystemRecording() {
    if (voice.nativeSysRecording) {
      stopNativeSystemRecording();
      return;
    }
    if (voice.sysRecorder && voice.sysRecorder.state !== 'inactive') {
      try { voice.sysRecorder.stop(); } catch {}
    }
    clearInterval(voice.sysTimer);
    voice.sysTimer = null;
    voice.sysStartedAt = 0;
    sysRecordBtn.classList.remove('recording');
    sysRecordLabel.textContent = '录系统音';
  }

  // ── App（Android）原生系统音录制：MediaProjection + AudioPlaybackCapture ──
  // 需要每次弹系统授权；只能录到"允许被捕获"的媒体类声音（通话类默认录不到）。
  async function startNativeSystemRecording() {
    const plugin = getSystemAudioPlugin();
    if (!plugin) {
      showRecordError('当前 App 没有系统音录制插件', '请使用带 SystemAudio 原生插件的安装包');
      return;
    }
    if (voice.recorder && voice.recorder.state !== 'inactive') stopRecording();
    try {
      dropZone.classList.remove('error');
      await plugin.start();
      // 用占位 recorder 让现有的"是否正在录系统音"判断（清空/换文件/切换输入时自动停）都能生效
      voice.sysRecorder = { state: 'recording', stop() {} };
      voice.nativeSysRecording = true;
      voice.nativeSysEpoch = voiceEpoch;
      voice.nativeSysStartedAt = Date.now();
      sysRecordBtn.classList.add('recording');
      sysRecordLabel.textContent = '停止 0:00';
      clearInterval(voice.sysTimer);
      voice.sysTimer = setInterval(() => {
        const sec = Math.floor((Date.now() - voice.nativeSysStartedAt) / 1000);
        sysRecordLabel.textContent = `停止 ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
        if (sec >= VOICE_MAX_SEC) stopSystemRecording();
      }, 250);
    } catch (err) {
      const msg = (err && err.message) || String(err);
      if (/cancel|取消|denied|拒绝/i.test(msg)) {
        showRecordError('没有开始录制系统音', '你取消或拒绝了系统授权。再点一次「录系统音」，在弹窗里允许录制/共享音频');
      } else {
        showRecordError('没能开始录制系统音', msg);
      }
    }
  }

  async function stopNativeSystemRecording() {
    const plugin = getSystemAudioPlugin();
    const epoch = voice.nativeSysEpoch;
    voice.nativeSysRecording = false;
    voice.sysRecorder = null;
    clearInterval(voice.sysTimer);
    voice.sysTimer = null;
    sysRecordBtn.classList.remove('recording');
    sysRecordLabel.textContent = '录系统音';
    if (!plugin) return;
    try {
      const res = await plugin.stop();
      if (epoch !== voiceEpoch) return; // 录制期间被清空/换了文件，这段作废
      if (!res || !res.pcmBase64) throw new Error((res && res.error) || '没有录到系统声音');
      const samples = base64Pcm16ToFloats(res.pcmBase64);
      const duration = Number(res.durationSec) || samples.length / 16000;
      if (duration < 0.4) throw new Error('录到的声音太短了（至少 0.4 秒）');
      // 全是静音通常不是"没点停止"，而是系统/对方 App 不允许被捕获（通话、微信语音消息等常见）
      let peak = 0;
      for (let i = 0; i < samples.length; i++) {
        const a = Math.abs(samples[i]);
        if (a > peak) peak = a;
      }
      if (peak < 0.0015) {
        showRecordError(
          '录到的全是静音',
          '系统没有把任何声音传给应用：常见原因是正在播放的 App 不允许被捕获（微信语音消息、语音通话等），或设备/系统限制了内录。可先放一段音乐或视频验证功能；也可以改用「录一段」对着外放录'
        );
        return;
      }
      applyDecodedVoice(samples, duration, '系统音录音', pcm16ToWavBlob(res.pcmBase64, 16000));
    } catch (err) {
      showRecordError('录制系统音失败', (err && err.message) || String(err));
    }
  }

  async function startSystemRecording() {
    if (isNativeApp()) return startNativeSystemRecording();
    // 和麦克风录音一样：必须是安全页面（本机 127.0.0.1 或 https）
    if (!window.isSecureContext) {
      showRecordError(
        '当前地址不是安全页面，浏览器禁止抓取系统声音',
        `现在是 ${location.origin}。请在本机用 http://127.0.0.1:5183 打开，或改用 https 地址`
      );
      return;
    }
    if (!canSystemRecord()) {
      showRecordError('当前浏览器不支持录制系统音', '请用桌面版 Chrome 或 Edge 打开本页；Firefox / Safari 不支持抓系统输出');
      return;
    }
    if (voice.recorder && voice.recorder.state !== 'inactive') stopRecording();

    try {
      // 选「整个屏幕」并勾选「同时分享系统音频」时，这个流里会带一条 audio 轨
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      const audioTracks = stream.getAudioTracks();
      if (!audioTracks.length) {
        stream.getTracks().forEach((t) => { try { t.stop(); } catch {} });
        showRecordError(
          '没有拿到系统声音',
          '弹窗里请选「整个屏幕」，并勾选「同时分享系统音频 / 共享音频」再点分享；选「窗口」一般不带声音'
        );
        return;
      }

      dropZone.classList.remove('error');
      voice.sysStream = stream;
      // 点浏览器浮条的「停止共享」时，音轨结束 → 自动收尾
      audioTracks[0].addEventListener('ended', () => stopSystemRecording());

      const chunks = [];
      const epoch = voiceEpoch;
      // 只把音频轨交给 MediaRecorder，视频轨保留只为维持共享会话
      const recorder = new MediaRecorder(new MediaStream(audioTracks));
      voice.sysRecorder = recorder;
      voice.sysChunks = chunks;
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size) chunks.push(e.data);
      };
      recorder.onstop = () => {
        stopSystemTracks();
        // 同麦克风录音：被清空后停下来的这段不再写回输入框
        if (epoch !== voiceEpoch) return;
        if (chunks.length) {
          const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
          handleAudioBlob(blob, '系统音录音');
        }
      };
      recorder.start();
      voice.sysStartedAt = Date.now();
      sysRecordBtn.classList.add('recording');
      sysRecordLabel.textContent = '停止 0:00';
      voice.sysTimer = setInterval(() => {
        const sec = Math.floor((Date.now() - voice.sysStartedAt) / 1000);
        sysRecordLabel.textContent = `停止 ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
        if (sec >= VOICE_MAX_SEC) stopSystemRecording();
      }, 250);
    } catch (err) {
      const name = (err && err.name) || '';
      if (name === 'NotAllowedError' || name === 'AbortError') {
        showRecordError('没有开始录制系统音', '你取消或拒绝了共享。再点一次「录系统音」，在弹窗里选屏幕并勾选共享系统音频');
      } else if (name === 'NotSupportedError') {
        showRecordError('当前浏览器不支持录制系统音', '请用桌面版 Chrome / Edge 打开 http://127.0.0.1:5183');
      } else {
        showRecordError('没能录制系统音', `${name || 'Error'}：${(err && err.message) || err}`);
      }
    }
  }

  // ── 分析 ────────────────────────────────────────────────────
  async function analyzeTextMode(textOverride) {
    const text = String(textOverride ?? voiceText.value).trim();
    if (!text) {
      voiceText.focus();
      return;
    }
    if (textOverride !== undefined) voiceText.value = text;
    updateCount();

    // 纯文字分析：停掉还在进行的录音，并清空语音区。
    // resetVoice 会让 voiceEpoch +1，所以刚停下的录音 onstop 回来时会被丢弃，不会事后写回。
    if (voice.recorder && voice.recorder.state !== 'inactive') stopRecording();
    if (voice.sysRecorder && voice.sysRecorder.state !== 'inactive') stopSystemRecording();
    resetVoice();

    setBusy(true);
    try {
      // 纯前端：规则 + LLM 都在浏览器里跑（LLM 在服务模式下自动改走本机代理）
      const out = await analyzeTextFull(text, hasLLM() ? llmConfig : null);
      renderResult(out.result, out.llmError || '');
      pushHistory(out.result);
    } catch (err) {
      renderError(`分析失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  }

  function formatClockShort(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }

  // App 原生只做「说话人分离 + 逐段转写」；逐人语气/规则卡/LLM 精修与互动概览在这里用和单句模式同一套内核算
  async function buildMultiResult(samples, diar, cfg) {
    const sr = 16000;
    const rawSegs = (diar.segments || []).slice().sort((a, b) => a.start - b.start);
    if (!rawSegs.length) throw new Error('没有识别到带文字的语音段（可能全是静音、音乐或噪声）');
    const bySpeaker = new Map();
    for (const s of rawSegs) {
      if (!bySpeaker.has(s.speaker)) bySpeaker.set(s.speaker, []);
      bySpeaker.get(s.speaker).push(s);
    }
    // 说话人按首次出现顺序重编号为 1..N
    const order = [...bySpeaker.keys()].sort((a, b) => bySpeaker.get(a)[0].start - bySpeaker.get(b)[0].start);
    const noOf = new Map(order.map((id, i) => [id, i + 1]));
    const segs = rawSegs.map((s) => ({ start: s.start, end: s.end, speaker: noOf.get(s.speaker), text: s.text, emotion: s.emotion || '', event: s.event || '' }));

    // 整体互动（LLM）与逐人精修并行发出，省一轮等待
    let overview = null;
    let overviewError = '';
    const overviewPromise = cfg
      ? chatOverview(
          segs.map((s, i) => ({ i, sender: `说话人${s.speaker}`, time: formatClockShort(s.start), text: s.text })),
          cfg
        )
          .then((o) => {
            overview = o;
          })
          .catch((err) => {
            overviewError = (err && err.message) || String(err);
          })
      : Promise.resolve();

    const speakers = await Promise.all(
      order.map(async (id) => {
        const no = noOf.get(id);
        const list = bySpeaker.get(id);
        // 拼接该说话人自己的片段（最多 120 秒；段间留 0.12 秒静音）
        const maxSamples = 120 * sr;
        const pieces = [];
        let total = 0;
        for (const s of list) {
          let a = Math.max(0, Math.floor(s.start * sr));
          let b = Math.min(samples.length, Math.ceil(s.end * sr));
          if (b - a < 160) continue;
          if (total + (b - a) > maxSamples) {
            b = a + (maxSamples - total);
            if (b - a < 160) break;
          }
          pieces.push(samples.subarray(a, b));
          total += b - a;
        }
        const gap = Math.round(0.12 * sr);
        const spkSamples = new Float32Array(total + gap * Math.max(0, pieces.length - 1));
        let off = 0;
        pieces.forEach((p, i) => {
          spkSamples.set(p, off);
          off += p.length;
          if (i < pieces.length - 1) off += gap;
        });

        const text = list.map((s) => s.text).join('');
        // 说话人的文字全部来自 ASR 转写：标点风格类规则（短句加句号等）不参与判断
        const ruleResult = analyzeVoiceSamples(spkSamples, { text, fromAsr: true });
        ruleResult.asr = {
          text,
          language: 'zh',
          backend: diar.backend || 'sherpa-onnx · SenseVoice',
          model: 'SenseVoice-small (int8)',
          segments: [],
          emotion: list[0].emotion || '',
          event: list[0].event || '',
        };
        let result = ruleResult;
        let llmError = '';
        if (cfg) {
          try {
            const out = await processVoiceWithLLM(spkSamples, ruleResult, cfg);
            result = out.result;
            llmError = out.llmError || '';
          } catch (err) {
            llmError = (err && err.message) || String(err);
          }
        }
        const totalSec = list.reduce((n, s) => n + Math.max(0, s.end - s.start), 0);
        return { id, label: `说话人${no}`, segmentCount: list.length, totalSec: Number(totalSec.toFixed(2)), text, result, llmError };
      })
    );

    // 等整体互动（与逐人精修并行发出，和聊天模式共用同一个概览提示词）
    await overviewPromise;
    const errors = [];
    for (const sp of speakers) {
      if (sp.llmError) {
        errors.push(sp.llmError);
        break;
      }
    }
    if (overviewError) errors.push(overviewError);
    return {
      result: {
        kind: 'multi',
        durationSec: diar.durationSec || Number((samples.length / sr).toFixed(2)),
        speakerCount: speakers.length,
        segmentCount: segs.length,
        segments: segs,
        speakers,
        overview,
        backend: diar.backend || 'sherpa-onnx · SenseVoice + pyannote + campplus',
        elapsedMs: diar.elapsedMs || 0,
      },
      llmError: errors.join('；'),
    };
  }

  async function analyzeVoiceMode() {
    if (busy) return;
    if (!voice.samples) {
      dropZone.classList.remove('error');
      void dropZone.offsetWidth;
      dropZone.classList.add('error');
      dzTitle.textContent = '还没有语音';
      dzSub.textContent = '先选一段语音文件，或点下面的「录一段」';
      return;
    }
    setBusy(true);
    try {
      // 多人对话录音：说话人分离 + 逐段转写 → 每位说话人各自测语气/规则卡（有 LLM 再精修）+ 整体互动
      if (multiToggle && multiToggle.checked) {
        const cfg = hasLLM() ? llmConfig : null;
        if (isNativeApp()) {
          const sv = getSenseVoicePlugin();
          if (!sv || typeof sv.diarize !== 'function') throw new Error('当前 App 内核不支持说话人分离（请安装 0.8.0 及以上版本）');
          multiStatus.className = 'asr-status';
          multiStatus.textContent = 'App 说话人分离中（SenseVoice + 声纹）…';
          const diar = await sv.diarize({ audio: encodePcm16Base64(voice.samples), numSpeakers: 0 });
          const out = await buildMultiResult(voice.samples, diar || {}, cfg);
          multiStatus.className = 'asr-status ok';
          multiStatus.textContent = `说话人分离已就绪 · ${out.result.speakerCount} 位说话人 · ${Math.round(out.result.elapsedMs || 0)}ms`;
          renderMultiResult(out.result, out.llmError || '');
        } else if (serverMode) {
          multiStatus.className = 'asr-status';
          multiStatus.textContent = '服务端说话人分离中（SenseVoice + pyannote + 声纹）…';
          const resp = await fetch('/api/diarize', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ audio: encodePcm16Base64(voice.samples), numSpeakers: 0, llm: cfg || undefined }),
          });
          const data = await resp.json().catch(() => ({}));
          if (!resp.ok || !data.ok) throw new Error((data && data.error) || `HTTP ${resp.status}`);
          multiStatus.className = 'asr-status ok';
          multiStatus.textContent = `说话人分离已就绪 · ${data.result.speakerCount} 位说话人 · ${data.result.elapsedMs}ms`;
          renderMultiResult(data.result, data.llmError || '');
        } else {
          throw new Error('纯静态网页没有说话人分离能力：请用 Node 服务启动并通过 http://127.0.0.1:5183 打开，或使用 Android App 0.8.0+');
        }
        return;
      }

      let text = voiceText.value.trim().slice(0, 3000);
      let asr = null;
      let asrWarning = '';
      if (!text && asrToggle.checked) {
        // 送 ASR 前：裁掉首尾静音、压缩过长停顿、峰值归一到 -3dBFS（原始采样留给语气分析）
        const prep = prepareForAsr(voice.samples);
        if (prep.silent) {
          asrWarning = '这段录音几乎全是静音（没有说话声），就不送识别了。';
        } else {
          const r = await runAsr(prep.samples);
          if (r.ok) {
            asr = r.asr;
            if (r.text) {
              // 规则层的同音字修正（好吧/你忙吧/再说…）+ 去掉 ASR 习惯补在句尾的「。」
              // （句号是识别模型加的、不是对方打的，留着会误触发「短句加句号」这类标点习惯判断）；LLM 纠错在下一步继续做
              text = stripAsrTrailingPeriod(applyAsrFixes(r.text.slice(0, 3000)));
              asr = { ...asr, text };
            } else {
              asrWarning = '没有识别出清晰的语音内容（可能是环境音、纯音乐，或说话太轻、太吵）。';
            }
          } else {
            asrWarning = r.error || 'ASR 失败';
          }
        }
      }

      // 语气（原始采样）→ 叠 ASR 文字（规则修正）→ 可选 LLM（同音字纠错 + 卡片）
      // fromAsr：文字来自语音转写时，标点风格类规则不参与判断
      const result = analyzeVoiceSamples(voice.samples, { text, fromAsr: Boolean(asr && asr.text) });
      result.asr = asr;
      result.asrWarning = asrWarning;
      const out = await processVoiceWithLLM(voice.samples, result, hasLLM() ? llmConfig : null);
      renderResult(out.result, out.llmError || '');
      pushHistory(out.result);
    } catch (err) {
      renderError(`分析失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  }

  // ASR 优先级：
  //  App（原生 Capacitor）：SenseVoice（sherpa-onnx，离线）
  //  网页：挂着 Node 服务且本机 8790 就绪 → 本机 Whisper large-v3-turbo；否则浏览器内 Whisper（WASM）
  async function runAsr(samples) {
    if (isNativeApp()) {
      const sv = getSenseVoicePlugin();
      if (sv && typeof sv.transcribe === 'function') {
        try {
          asrStatus.className = 'asr-status';
          asrStatus.textContent = 'App 内置 ASR：SenseVoice 识别中…';
          const t0 = performance.now();
          const res = await sv.transcribe({ audio: encodePcm16Base64(samples) });
          const text = String((res && res.text) || '').trim();
          const ms = Number(res && res.elapsedMs) || Math.round(performance.now() - t0);
          asrStatus.textContent = `App 内置 ASR 已就绪 · SenseVoice-small（sherpa-onnx，离线，${ms}ms）`;
          asrStatus.className = 'asr-status ok';
          return {
            ok: true,
            asr: {
              text,
              language: stripAsrTag(res && res.lang) || 'zh',
              backend: 'sherpa-onnx · SenseVoice',
              model: 'SenseVoice-small (int8)',
              emotion: stripAsrTag(res && res.emotion),
              event: stripAsrTag(res && res.event),
              segments: [],
            },
            text,
          };
        } catch (err) {
          const msg = (err && err.message) || String(err);
          asrStatus.textContent = `SenseVoice 不可用：${msg}`;
          asrStatus.className = 'asr-status err';
          return { ok: false, error: `SenseVoice 识别失败：${msg}` };
        }
      }
    }
    if (serverMode && serverAsrReady) {
      try {
        const resp = await fetch('/api/asr', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ audio: encodePcm16Base64(samples) }),
        });
        const data = await resp.json();
        if (data.ok && data.asr) return { ok: true, asr: data.asr, text: data.asr.text || '' };
        return { ok: false, error: data.error || '本机 ASR 失败' };
      } catch {
        return runBrowserAsr(samples); // 服务端 ASR 请求失败就退回浏览器本地
      }
    }
    return runBrowserAsr(samples);
  }

  async function runBrowserAsr(samples) {
    asrStatus.className = 'asr-status';
    asrStatus.textContent = '浏览器本地 ASR：准备中…';
    try {
      const nativeNow = isNativeApp();
      // App 包内自带模型；网页版只要站点下也有 dist/models 就同源加载（全离线），否则才联网下载
      const localNow = nativeNow || (await probeLocalWhisper());
      const label = nativeNow ? 'App 内置 ASR' : '浏览器本地 ASR';
      const text = await transcribeInBrowser(samples, {
        model: 'onnx-community/whisper-base',
        language: 'zh',
        modelHost: localNow ? `${location.origin}/models/` : undefined,
        modelTemplate: localNow ? '{model}/' : undefined,
        onProgress: (p) => {
          if (p.status === 'progress' && p.total) {
            const pct = Math.min(100, Math.round((p.loaded / p.total) * 100));
            asrStatus.textContent = localNow
              ? `${label}：加载${nativeNow ? '内置' : '本地'}模型 ${p.file || ''} ${pct}%`
              : `${label}：下载模型 ${p.file || ''} ${pct}%（首次约 80MB，之后走缓存）`;
          } else if (p.status === 'initiate' || p.status === 'download') {
            asrStatus.textContent = `${label}：加载模型 ${p.file || ''}`;
          }
        },
      });
      asrStatus.textContent = localNow ? `${label} 已就绪 · whisper-base（离线）` : '浏览器本地 ASR 已就绪 · whisper-base（离线）';
      asrStatus.className = 'asr-status ok';
      return {
        ok: true,
        asr: { text, language: 'zh', backend: 'transformers.js', model: 'whisper-base', segments: [] },
        text,
      };
    } catch (err) {
      asrStatus.textContent = `浏览器本地 ASR 失败：${err.message}`;
      asrStatus.className = 'asr-status err';
      return { ok: false, error: `浏览器本地 ASR 失败：${err.message}` };
    }
  }

  // 聊天模式 → 聊天分析；单句模式：有语音走语音（文字作可选转写），没语音只分析文字
  function analyze(textOverride) {
    if (inputMode === 'chat') return analyzeChatMode();
    if (textOverride !== undefined) return analyzeTextMode(textOverride);
    if (voice.samples) return analyzeVoiceMode();
    if (voiceText.value.trim()) return analyzeTextMode();
    voiceText.focus();
  }

  // ── 聊天记录分析 ────────────────────────────────────────────
  async function analyzeChatMode() {
    const raw = chatInput.value.trim();
    if (!raw) {
      chatInput.focus();
      return;
    }
    if (busy) return;

    const parsed = parseChat(raw);
    if (!parsed.length) {
      renderError('没认出聊天格式。支持：①「昵称 2024-05-01 21:03:12」下一行写内容；②「2024-05-01 21:03:12 昵称(123456)」；③「[21:03] 昵称：内容」；④「昵称：内容」');
      return;
    }
    if (parsed.length > MAX_CHAT_MESSAGES) {
      renderError(`聊天记录有 ${parsed.length} 条，先控制在 ${MAX_CHAT_MESSAGES} 条以内（可以截取最要紧的一段）`);
      return;
    }

    setBusy(true);
    try {
      // 纯前端：规则逐条 + 可选 LLM（精判 + 概览）都在浏览器里编排
      const out = await analyzeChatFull(raw, hasLLM() ? llmConfig : null);
      renderChatResult(out.result);
    } catch (err) {
      renderError(`分析失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  }

  function renderChatMessageCard(m) {
    const badge = (lv) =>
      `<span class="likelihood ${lv}">${LIKELIHOOD_TEXT[lv] || '有可能'}</span>`;
    const subs = (m.subtexts || []).length
      ? `<ul class="subtext-list">${m.subtexts
          .map(
            (s) => `<li>${badge(s.likelihood)}<div><p class="meaning">${escapeHtml(s.meaning)}</p>${
              s.why ? `<p class="why">依据：${escapeHtml(s.why)}</p>` : ''
            }</div></li>`
          )
          .join('')}</ul>`
      : `<p class="empty-note">没测出什么特别的心思，听起来就是字面意思。</p>`;
    const cues = (m.cues || []).length
      ? `<div class="ci-cues">${m.cues
          .map(
            (c) =>
              `<span class="ci-cue" title="${escapeHtml(c.note || '')}">${escapeHtml(c.group)} · ${escapeHtml(c.label)}</span>`
          )
          .join('')}</div>`
      : '';
    return `
      <div class="ci-verdict level-${escapeHtml(m.level)}">
        <b>${escapeHtml(m.verdictText || '')}</b>
        <span class="score-tag">${m.source === 'rules+llm' ? `LLM 精判 · 规则分 ${escapeHtml(m.score ?? '')}` : `信号分 ${escapeHtml(m.score ?? '')}`}</span>
        ${m.contextNotes && m.contextNotes.length ? `<span class="ci-ctx">${escapeHtml(m.contextNotes.join('；'))}</span>` : ''}
      </div>
      <p class="ci-summary">${escapeHtml(m.summary || '')}</p>
      ${m.llmNote ? `<div class="notice warn">${escapeHtml(m.llmNote)}</div>` : ''}
      ${subs}
      ${cues}
      ${m.reply ? `<div class="reply-card"><h4>可以这样回</h4><p>${escapeHtml(m.reply)}</p></div>` : ''}`;
  }

  function renderChatResult(r) {
    resultSection.hidden = false;
    const isLLM = r.source === 'rules+llm';
    const notices = [];
    if (r.llmError) {
      notices.push(`<div class="notice warn">LLM 部分失败，已退回本地规则结果：${escapeHtml(r.llmError)}</div>`);
    }

    const overviewHtml = r.overview
      ? `<div class="overview-card">
          <div class="ov-top">
            <span class="ov-badge">整体概览</span>
            ${r.overview.mood ? `<span class="ov-mood">${escapeHtml(r.overview.mood)}</span>` : ''}
          </div>
          ${r.overview.overview ? `<p class="ov-text">${escapeHtml(r.overview.overview)}</p>` : ''}
          ${
            (r.overview.dynamics || []).length
              ? `<ul class="ov-dyn">${r.overview.dynamics
                  .map((d) => `<li><b>${escapeHtml(d.speaker)}</b>：${escapeHtml(d.note)}</li>`)
                  .join('')}</ul>`
              : ''
          }
          ${r.overview.advice ? `<p class="ov-advice">建议：${escapeHtml(r.overview.advice)}</p>` : ''}
        </div>`
      : '';

    const speakersHtml = (r.speakers || [])
      .map(
        (s) => `
        <div class="speaker-card">
          <div class="sp-head"><span class="sp-name">${escapeHtml(s.name)}</span><span class="sp-count">${s.count} 条</span></div>
          <div class="sp-stats">很可能 ${s.high} · 可能 ${s.medium} · 字面 ${s.low}</div>
          <div class="sp-tags">${
            (s.topLabels || []).length
              ? s.topLabels.map((l) => `<span class="sp-tag">${escapeHtml(l.label)} ×${l.count}</span>`).join('')
              : '<span class="sp-tag muted">没有命中信号</span>'
          }</div>
        </div>`
      )
      .join('');

    const highlightsHtml = (r.highlights || []).length
      ? r.highlights
          .map(
            (h) => `
        <div class="hl-card level-${escapeHtml(h.level)}">
          <div class="hl-top">
            <span class="hl-pos">#${h.i + 1}</span>
            <span class="hl-sender">${escapeHtml(h.sender)}${h.time ? ` · ${escapeHtml(h.time)}` : ''}</span>
            <span class="hl-verdict">${escapeHtml(h.verdictText || '')}${h.refined ? ' · LLM 精判' : ''}</span>
          </div>
          ${h.prev ? `<p class="hl-prev">上一句 · ${escapeHtml(h.prev.sender)}：${escapeHtml(h.prev.text)}</p>` : ''}
          <p class="hl-text">“${escapeHtml(h.text)}”</p>
          <ul class="hl-subs">${(h.subtexts || [])
            .map(
              (s) =>
                `<li><span class="hl-lk">${LIKELIHOOD_TEXT[s.likelihood] || '有可能'}</span>${escapeHtml(s.meaning)}</li>`
            )
            .join('')}</ul>
          ${
            (h.cues || []).length
              ? `<p class="hl-cues">线索：${h.cues.map((c) => escapeHtml(`${c.group}·${c.label}`)).join('、')}</p>`
              : ''
          }
          ${h.reply ? `<p class="hl-reply">可以这样回：${escapeHtml(h.reply)}</p>` : ''}
        </div>`
          )
          .join('')
      : '<p class="empty-note">这段对话里没有哪条消息命中明显信号。</p>';

    const timelineHtml = (r.messages || [])
      .map(
        (m) => `
        <details class="ci-item level-${escapeHtml(m.level)}${m.keyMoment ? ' key' : ''}">
          <summary>
            <span class="ci-dot ${escapeHtml(m.level)}"></span>
            <span class="ci-meta">${m.time ? `<span class="ci-time">${escapeHtml(m.time)}</span>` : ''}<span class="ci-sender">${escapeHtml(m.sender)}</span></span>
            <span class="ci-text">${escapeHtml(m.text)}</span>
            ${m.level !== 'low' ? `<span class="ci-tag ${escapeHtml(m.level)}">${escapeHtml(m.verdictText)}</span>` : ''}
            ${m.refined ? '<span class="ci-tag llm">LLM</span>' : ''}
          </summary>
          <div class="ci-body">${renderChatMessageCard(m)}</div>
        </details>`
      )
      .join('');

    resultSection.innerHTML = `
      <div class="chat-head">
        <div>
          <div class="chat-title">聊天记录分析</div>
          <p class="chat-sub">${r.count} 条消息 · ${r.speakersCount} 位发言人 · ${isLLM ? '本地规则 + LLM' : '本地规则'}</p>
        </div>
        <button id="copyChatBtn" class="link-btn" type="button">复制结果</button>
      </div>
      <div class="result-body">
        ${notices.join('')}
        ${overviewHtml}
        <div class="block">
          <h4>说话人</h4>
          <div class="speaker-grid">${speakersHtml}</div>
        </div>
        <div class="block">
          <h4>最值得留意的几条<small>带上一句上下文</small></h4>
          <div class="hl-list">${highlightsHtml}</div>
        </div>
        <div class="block">
          <h4>全部消息<small>点任意一条看它的提示卡</small></h4>
          <div class="chat-timeline">${timelineHtml}</div>
        </div>
      </div>`;

    const copyBtn = $('copyChatBtn');
    if (copyBtn) copyBtn.addEventListener('click', () => copyResult(copyBtn));
    revealResultOnMobile();
  }

  function renderMultiResult(r, llmError) {
    resultSection.hidden = false;
    const notices = [];
    if (llmError) notices.push(`<div class="notice warn">LLM 部分失败，已退回本地规则结果：${escapeHtml(llmError)}</div>`);
    const overviewHtml = r.overview
      ? `<div class="overview-card">
          <div class="ov-top"><span class="ov-badge">整体互动</span>${r.overview.mood ? `<span class="ov-mood">${escapeHtml(r.overview.mood)}</span>` : ''}</div>
          ${r.overview.overview ? `<p class="ov-text">${escapeHtml(r.overview.overview)}</p>` : ''}
          ${
            (r.overview.dynamics || []).length
              ? `<ul class="ov-dyn">${r.overview.dynamics.map((d) => `<li><b>${escapeHtml(d.speaker)}</b>：${escapeHtml(d.note)}</li>`).join('')}</ul>`
              : ''
          }
          ${r.overview.advice ? `<p class="ov-advice">建议：${escapeHtml(r.overview.advice)}</p>` : ''}
        </div>`
      : `<div class="notice">还没有整体互动判断（谁主导、谁回避、怎么接话）——配置 LLM 后再听一次，会按说话人分别精修并给出互动概览。</div>`;
    const badge = (lv) => `<span class="likelihood ${lv}">${LIKELIHOOD_TEXT[lv] || '有可能'}</span>`;
    const spkCards = (r.speakers || [])
      .map((sp) => {
        const res = sp.result || {};
        const subs = (res.subtexts || []).length
          ? `<ul class="subtext-list">${res.subtexts
              .map(
                (s) =>
                  `<li>${badge(s.likelihood)}<div><p class="meaning">${escapeHtml(s.meaning)}</p>${
                    s.why ? `<p class="why">依据：${escapeHtml(s.why)}</p>` : ''
                  }</div></li>`
              )
              .join('')}</ul>`
          : `<p class="empty-note">没测出什么特别的心思。</p>`;
        const cues = (res.cues || []).length
          ? `<div class="ci-cues">${res.cues.map((c) => `<span class="ci-cue">${escapeHtml(c.group)} · ${escapeHtml(c.label)}</span>`).join('')}</div>`
          : '';
        return `<div class="mu-spk-card mu-spk-${sp.id + 1}">
            <div class="mu-spk-head">
              <span class="mu-spk-name"><span class="mu-spk-dot"></span>${escapeHtml(sp.label)}</span>
              <span class="mu-spk-meta">${sp.segmentCount} 段 · 共 ${sp.totalSec} 秒</span>
              ${res.source === 'rules+llm' ? '<span class="ci-tag llm">LLM 精判</span>' : ''}
            </div>
            <div class="verdict level-${escapeHtml(res.level || 'low')}">
              <div class="verdict-title">${escapeHtml(res.verdictText || '')}<span class="score-tag">${res.source === 'rules+llm' ? 'LLM 精判' : `信号分 ${escapeHtml(res.score ?? '')}`}</span></div>
              <p class="verdict-summary">${escapeHtml(res.summary || '')}</p>
            </div>
            ${subs}${cues}
            ${res.reply ? `<div class="reply-card"><h4>可以这样回</h4><p>${escapeHtml(res.reply)}</p></div>` : ''}
            ${res.prosody || res.prosodyText ? `<details class="mu-spk-prosody"><summary>看 ${escapeHtml(sp.label)} 的语气测量</summary>${renderProsodyBlock(res)}</details>` : ''}
          </div>`;
      })
      .join('');
    const transcript = (r.segments || [])
      .map(
        (s) => `<div class="mu-seg mu-spk-${s.speaker}">
            <span class="mu-time">${formatClockShort(s.start)}–${formatClockShort(s.end)}</span>
            <span class="mu-spk">说话人${s.speaker}</span>
            <p class="mu-text">${escapeHtml(s.text)}</p>
          </div>`
      )
      .join('');
    resultSection.innerHTML = `
      <div class="mu-head">
        <div>
          <div class="mu-title">多人对话录音分析</div>
          <p class="mu-sub">${Number(r.durationSec || 0).toFixed(1)} 秒 · ${r.speakerCount} 位说话人 · ${r.segmentCount} 段语音 · ${escapeHtml(r.backend || '')}${r.elapsedMs ? ` · 分离转写 ${Math.round(r.elapsedMs / 100) / 10}s` : ''}</p>
        </div>
        <button id="copyMultiBtn" class="link-btn" type="button">复制结果</button>
      </div>
      <div class="result-body">
        ${notices.join('')}
        ${overviewHtml}
        <div class="block">
          <h4>每位说话人<small>只用他自己那几段的声音测语气</small></h4>
          <div class="mu-speaker-grid">${spkCards}</div>
        </div>
        <div class="block">
          <h4>说话人时间轴<small>自动分离 + 逐段转写 · 编号按首次出现顺序，不等于真实身份</small></h4>
          <div class="mu-transcript">${transcript}</div>
        </div>
      </div>`;
    const copyBtn = $('copyMultiBtn');
    if (copyBtn) copyBtn.addEventListener('click', () => copyResult(copyBtn));
    revealResultOnMobile();
  }

  // 手机上结果面板在输入面板下方：渲染完自动滚过去，省得用户找不到
  function revealResultOnMobile() {
    if (!window.matchMedia || !window.matchMedia('(max-width: 640px)').matches) return;
    setTimeout(() => {
      try {
        resultSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } catch {
        resultSection.scrollIntoView();
      }
    }, 80);
  }

  function renderError(message) {
    resultSection.hidden = false;
    resultSection.innerHTML = `
      <div class="verdict level-low">
        <div class="verdict-dot"></div>
        <div>
          <div class="verdict-title">没能完成分析</div>
          <p class="verdict-summary">${escapeHtml(message)}</p>
        </div>
      </div>`;
    revealResultOnMobile();
  }

  // ── 语气测量面板 ────────────────────────────────────────────
  function renderProsodyBlock(r) {
    const p = r.prosody;
    if (!p) return '';

    const rate = p.speechRate || {};
    const unit = p.unit || '字';
    const pauses = p.pauses || {};
    const pitch = p.pitch || {};
    const loud = p.loudness || {};
    const tail = pitch.tailDeltaSemitones;
    const tailWord = tail == null ? '' : tail >= 1.2 ? '上扬' : tail <= -2.5 ? '下沉' : '平稳';
    const emph = p.emphasis || [];

    const metric = (k, v, s = '') =>
      `<div class="p-metric"><span class="k">${k}</span><span class="v">${escapeHtml(v)}</span><span class="s">${escapeHtml(s)}</span></div>`;

    const metrics = [
      metric('语速', rate.perSecSpeaking != null ? `${rate.perSecSpeaking} ${unit}/秒` : '—', rate.perSecSpeaking != null ? `发声段内 · 全段 ${rate.perSecTotal}` : '贴上文字可测语速'),
      metric('停顿', `${pauses.count ?? 0} 次`, `共 ${pauses.totalSec ?? 0} 秒 · 占 ${Math.round((pauses.ratio ?? 0) * 100)}%`),
      metric('中位音高', pitch.medianNote || '—', pitch.medianHz ? `${pitch.medianHz} Hz · 音域 ${pitch.rangeSemitones ?? '—'} 半音` : '未检测到清晰音高'),
      metric('句尾走向', tail == null ? '—' : `${tail > 0 ? '+' : ''}${tail} 半音`, tail == null ? '' : `${tailWord} · 波动 ±${pitch.variabilitySemitones ?? '—'} 半音`),
      metric('音量走势', loud.trend || '—', `动态 ${loud.rangeDb ?? '—'} dB · 平均 ${loud.meanDb ?? '—'} dB`),
      metric('加重音', emph.length ? `${emph.length} 处` : '无', emph.length ? emph.map((e) => `第 ${e.start} 秒`).join('、') : '没有明显加重'),
    ].join('');

    return `
      <div class="block">
        <div class="prosody-block">
          <h4>语气测量 <small>语速 · 停顿 · 音高 · 音量（参考 AI-hear prosody 口径）</small></h4>
          <div class="p-metrics">${metrics}</div>
          ${renderContourSvg(p)}
          <div class="p-legend">
            <span><i class="lg-pitch"></i>音高（越高越靠上）</span>
            <span><i class="lg-db"></i>音量</span>
            <span><i class="lg-pause"></i>停顿</span>
          </div>
          ${r.prosodyText ? `<details class="p-desc"><summary>测量原文（给模型看的那段描述）</summary><pre>${escapeHtml(r.prosodyText)}</pre></details>` : ''}
        </div>
      </div>`;
  }

  function renderContourSvg(p) {
    const W = 600, H = 120;
    const padL = 10, padR = 10, padT = 12, padB = 14;
    const dur = Math.max(p.durationSec || 0.1, 0.1);
    const contour = p.contour || [];
    const x = (t) => padL + (Math.min(t, dur) / dur) * (W - padL - padR);

    // 停顿背景
    const pauseRects = (p.pauses?.detail || [])
      .map((it) => {
        const x1 = x(it.start), x2 = x(it.end);
        return `<rect x="${x1.toFixed(1)}" y="${padT}" width="${Math.max(1, x2 - x1).toFixed(1)}" height="${H - padT - padB}" fill="#ece3d2" opacity="0.75" />`;
      })
      .join('');

    // 音量柱（-60..0 dB 映射到底部高度）
    const dbBars = contour
      .map((c) => {
        const h = Math.max(1, Math.min(1, ((c.db ?? -60) + 60) / 60)) * (H - padT - padB) * 0.55;
        const xc = x(c.t);
        return `<rect x="${(xc - 1.5).toFixed(1)}" y="${(H - padB - h).toFixed(1)}" width="3" height="${h.toFixed(1)}" fill="#9bb08a" opacity="0.38" rx="1" />`;
      })
      .join('');

    // 音高折线
    const midis = contour.filter((c) => c.midi != null).map((c) => c.midi);
    let pitchPath = '';
    if (midis.length >= 2) {
      const lo = Math.min(...midis) - 1;
      const hi = Math.max(...midis) + 1;
      const y = (m) => H - padB - ((m - lo) / Math.max(hi - lo, 1)) * (H - padT - padB);
      let d = '';
      let open = false;
      for (const c of contour) {
        if (c.midi == null) { open = false; continue; }
        d += `${open ? 'L' : 'M'}${x(c.t).toFixed(1)},${y(c.midi).toFixed(1)} `;
        open = true;
      }
      pitchPath = `<path d="${d}" fill="none" stroke="#b45309" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" />`;
    }

    return `<svg class="p-chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="音高与音量走势图">
      ${pauseRects}${dbBars}${pitchPath}
    </svg>`;
  }

  function renderResult(r, llmError) {
    resultSection.hidden = false;

    const isLLM = r.source === 'rules+llm';
    const isVoice = r.mode === 'voice';
    const likelihoodBadge = (lv) =>
      `<span class="likelihood ${lv}">${LIKELIHOOD_TEXT[lv] || '有可能'}</span>`;

    const subtextsHtml = r.subtexts.length
      ? `<ul class="subtext-list">${r.subtexts
          .map(
            (s) => `
          <li>
            ${likelihoodBadge(s.likelihood)}
            <div>
              <p class="meaning">${escapeHtml(s.meaning)}</p>
              ${s.why ? `<p class="why">依据：${escapeHtml(s.why)}</p>` : ''}
            </div>
          </li>`
          )
          .join('')}</ul>`
      : `<p class="empty-note">没测出什么特别的心思，听起来就是字面意思。</p>`;

    const cuesHtml = r.cues.length
      ? `<div class="cue-list">${r.cues
          .map(
            (c) => `
          <div class="cue">
            <span class="cue-group">${escapeHtml(c.group)}</span>
            <div class="cue-main">
              <span class="cue-label">${escapeHtml(c.label)}</span>
              ${c.matched
                .map((m) => `<code class="cue-hit">${escapeHtml(m)}</code>`)
                .join('')}
            </div>
            <p class="cue-note">${escapeHtml(c.note)}</p>
          </div>`
          )
          .join('')}</div>`
      : `<p class="empty-note">没有命中规则库里的典型信号。</p>`;

    const softenersHtml = r.softeners.length
      ? `<div class="block"><h4>缓和信号</h4><div class="softeners">
          ${r.softeners
            .map((s) => `<span class="softener">${escapeHtml(s.label)}</span>`)
            .join('')}
          <p class="softeners-note">${escapeHtml(r.softeners.map((s) => s.note).join(' '))}</p>
        </div></div>`
      : '';

    const notices = [];
    if (isVoice && r.asrWarning) {
      notices.push(`<div class="notice warn">语音识别（ASR）：${escapeHtml(r.asrWarning)}</div>`);
    }
    if (llmError) {
      notices.push(
        `<div class="notice warn">LLM 增强失败，已退回本地规则结果：${escapeHtml(llmError)}</div>`
      );
    }
    if (isLLM && r.llmNote) {
      notices.push(`<div class="notice warn">${escapeHtml(r.llmNote)}</div>`);
    }

    const asrBlock =
      isVoice && r.asr && r.asr.text
        ? `<div class="block">
            <h4>语音识别<small>${escapeHtml(r.asr.backend || 'ASR')}${r.asr.language ? ` · ${escapeHtml(r.asr.language)}` : ''} · 自动转写${r.asrCorrected ? ' · 已纠错' : ''}</small></h4>
            <p class="asr-text">${escapeHtml(r.asr.text)}</p>
            ${r.asrCorrected && r.asrRawText ? `<p class="asr-note">同音字纠错前：${escapeHtml(r.asrRawText)}</p>` : ''}
            <p class="asr-note">识别可能有错字；不对的话，可以直接改在上面的文字框里再听一次（手填文字优先）。</p>
          </div>`
        : '';

    resultSection.innerHTML = `
      <div class="verdict level-${escapeHtml(r.level)}">
        <div class="verdict-dot"></div>
        <div>
          <div class="verdict-title">
            ${escapeHtml(r.verdictText)}
            <span class="score-tag">${isLLM ? '规则信号分' : '信号分'} ${escapeHtml(r.score)}</span>
          </div>
          <p class="verdict-summary">${escapeHtml(r.summary)}</p>
        </div>
      </div>

      <div class="result-body">
        ${notices.join('')}

        <div class="grid2">
          <div class="block">
            <h4>字面意思</h4>
            <p class="literal-box">${escapeHtml(r.literal || r.text || '（未提供转写文字）')}</p>
          </div>
          <div class="block">
            <h4>居心“可”测</h4>
            ${subtextsHtml}
          </div>
        </div>

        ${asrBlock}
        ${isVoice ? renderProsodyBlock(r) : ''}

        <div class="block">
          <h4>判断线索</h4>
          ${cuesHtml}
        </div>

        ${softenersHtml}

        ${
          r.reply
            ? `<div class="reply-card">
                <h4>可以这样回</h4>
                <p>${escapeHtml(r.reply)}</p>
              </div>`
            : ''
        }

        <div class="result-foot">
          <span class="source-badge ${isLLM ? 'llm' : ''}">${isLLM ? '本地规则 + LLM 综合' : isVoice ? '本地规则（文字 + 语气）' : '本地规则'}</span>
          <span class="tip">${escapeHtml(r.tip || '')}</span>
          <button id="copyBtn" class="link-btn" type="button">复制结果</button>
        </div>
      </div>`;

    const copyBtn = $('copyBtn');
    if (copyBtn) copyBtn.addEventListener('click', () => copyResult(copyBtn));
    revealResultOnMobile();
  }

  async function copyResult(btn) {
    const text = resultSection.innerText.trim();
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = '已复制';
      setTimeout(() => (btn.textContent = '复制结果'), 1500);
    } catch {
      btn.textContent = '复制失败';
      setTimeout(() => (btn.textContent = '复制结果'), 1500);
    }
  }

  // ── 历史 ────────────────────────────────────────────────────
  function pushHistory(r) {
    const isVoice = r.mode === 'voice';
    const item = {
      text: r.text || (isVoice ? '（语音）' : ''),
      ts: Date.now(),
      level: r.level,
      verdictText: r.verdictText,
      mode: isVoice ? 'voice' : 'text',
    };
    history = history.filter((h) => !(h.text === item.text && h.mode === item.mode));
    history.unshift(item);
    history = history.slice(0, HISTORY_MAX);
    saveHistory();
    renderHistory();
  }

  const LEVEL_DOT = { high: 'high', medium: 'medium', low: 'low' };

  function renderHistory() {
    if (!history.length) {
      historyList.innerHTML = '';
      historyEmpty.hidden = false;
      return;
    }
    historyEmpty.hidden = true;
    historyList.innerHTML = history
      .map(
        (h, i) => `
      <li>
        <button class="history-item" type="button" data-index="${i}" title="${escapeHtml(h.text)}">
          <span class="h-text">${escapeHtml(h.text)}</span>
          <span class="h-meta">
            <span class="h-dot ${LEVEL_DOT[h.level] || 'low'}"></span>
            ${h.mode === 'voice' ? '语音 · ' : ''}${escapeHtml(h.verdictText || '')} · ${escapeHtml(timeLabel(h.ts))}
          </span>
        </button>
      </li>`
      )
      .join('');
  }

  // ── 设置 ────────────────────────────────────────────────────
  function openSettings() {
    setBaseUrl.value = llmConfig.baseUrl;
    setApiKey.value = llmConfig.apiKey;
    setModel.value = llmConfig.model;
    settingsStatus.hidden = true;
    dialog.showModal();
  }

  function showSettingsStatus(kind, message) {
    settingsStatus.hidden = false;
    settingsStatus.className = `settings-status ${kind}`;
    settingsStatus.textContent = message;
  }

  function readFormLLM() {
    return {
      baseUrl: setBaseUrl.value.trim(),
      apiKey: setApiKey.value.trim(),
      model: setModel.value.trim(),
    };
  }

  // 回车提交（隐式提交）与点「保存」走同一条路：都保存再关闭
  settingsForm.addEventListener('submit', (e) => {
    e.preventDefault();
    llmConfig = readFormLLM();
    try {
      localStorage.setItem(LLM_KEY, JSON.stringify(llmConfig));
    } catch {}
    refreshEnginePill();
    dialog.close();
  });

  $('closeSettings').addEventListener('click', () => dialog.close());

  testLLMBtn.addEventListener('click', async () => {
    const cfg = readFormLLM();
    if (!cfg.baseUrl || !cfg.apiKey || !cfg.model) {
      showSettingsStatus('err', '请先把接口地址、API Key、模型名三项填完整。');
      return;
    }
    testLLMBtn.disabled = true;
    testLLMBtn.textContent = '测试中…';
    try {
      const data = await testLLM(cfg); // 服务模式下自动走本机代理，纯静态时直连模型接口
      showSettingsStatus('ok', `连接成功：${data.model} 正常响应（${data.reply || '正常'}）。保存后生效。`);
    } catch (err) {
      showSettingsStatus('err', `连接失败：${err.message}`);
    } finally {
      testLLMBtn.disabled = false;
      testLLMBtn.textContent = '测试连接';
    }
  });

  clearLLMBtn.addEventListener('click', () => {
    setBaseUrl.value = '';
    setApiKey.value = '';
    setModel.value = '';
    showSettingsStatus('ok', '已清空表单。点「保存」后恢复为纯本地规则模式。');
  });

  // ── 事件绑定 ────────────────────────────────────────────────
  analyzeBtn.addEventListener('click', () => analyze());

  clearBtn.addEventListener('click', () => {
    if (inputMode === 'chat') {
      chatInput.value = '';
      updateCount();
      chatInput.focus();
      return;
    }
    if (voice.recorder && voice.recorder.state !== 'inactive') stopRecording();
    if (voice.sysRecorder && voice.sysRecorder.state !== 'inactive') stopSystemRecording();
    resetVoice();
    voiceText.value = '';
    updateCount();
    voiceText.focus();
  });

  // 输入类型切换：单句 · 语音 / 聊天记录
  document.querySelectorAll('.seg').forEach((b) => {
    b.addEventListener('click', () => setInputMode(b.dataset.input));
  });

  chatInput.addEventListener('input', updateCount);
  chatInput.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      analyzeChatMode();
    }
  });
  document.querySelectorAll('.chat-sample').forEach((btn) => {
    btn.addEventListener('click', () => {
      chatInput.value = CHAT_SAMPLE;
      updateCount();
      analyzeChatMode();
    });
  });

  voiceText.addEventListener('input', updateCount);
  voiceText.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      if (voice.samples) analyzeVoiceMode();
      else analyzeTextMode();
    }
  });

  // 点示例：只看文字（analyzeTextMode 里会停掉在录的、清空语音区）
  document.querySelectorAll('.sample').forEach((btn) => {
    btn.addEventListener('click', () => analyzeTextMode(btn.dataset.text));
  });

  // 语音：文件选择 / 拖拽 / 录音
  audioFile.addEventListener('change', () => {
    const file = audioFile.files && audioFile.files[0];
    if (file) handleAudioBlob(file, file.name);
  });

  ['dragenter', 'dragover'].forEach((evt) => {
    dropZone.addEventListener(evt, (e) => {
      e.preventDefault();
      dropZone.classList.add('dragover');
    });
  });
  ['dragleave', 'drop'].forEach((evt) => {
    dropZone.addEventListener(evt, (e) => {
      e.preventDefault();
      dropZone.classList.remove('dragover');
    });
  });
  dropZone.addEventListener('drop', (e) => {
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) handleAudioBlob(file, file.name);
  });

  // App 里勾选多人对话时顺手预热分离模型（后台加载，不阻塞）
  if (multiToggle) {
    multiToggle.addEventListener('change', () => {
      if (!multiToggle.checked || !isNativeApp()) return;
      const sv = getSenseVoicePlugin();
      if (sv && typeof sv.warmup === 'function') sv.warmup({ diarization: true }).catch(() => {});
    });
  }

  recordBtn.addEventListener('click', () => {
    if (voice.recorder && voice.recorder.state !== 'inactive') stopRecording();
    else startRecording();
  });

  sysRecordBtn.addEventListener('click', () => {
    if (voice.sysRecorder && voice.sysRecorder.state !== 'inactive') stopSystemRecording();
    else startSystemRecording();
  });

  historyList.addEventListener('click', (e) => {
    const btn = e.target.closest('.history-item');
    if (!btn) return;
    const item = history[Number(btn.dataset.index)];
    if (!item) return;
    if (item.mode === 'voice') return; // 语音记录不保存音频，无法回放
    analyzeTextMode(item.text);
  });

  $('clearHistory').addEventListener('click', () => {
    history = [];
    saveHistory();
    renderHistory();
  });

  $('openSettings').addEventListener('click', openSettings);
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });

  // ── 说话人分离（多人对话录音）可用性 ─────────────────────────
  async function refreshMultiStatus() {
    if (!multiToggle || !multiStatus) return;
    const set = (ok, text) => {
      multiToggle.disabled = !ok;
      if (!ok) multiToggle.checked = false;
      multiStatus.textContent = text;
      multiStatus.className = `asr-status ${ok ? 'ok' : 'err'}`;
    };
    if (isNativeApp()) {
      const sv = getSenseVoicePlugin();
      if (sv && typeof sv.diarize === 'function') {
        let diarOk = true;
        let diarErr = '';
        try {
          const st = await sv.status();
          if (st && st.diarization) {
            diarOk = st.diarization.available !== false;
            diarErr = st.diarization.error || '';
          }
        } catch {}
        if (diarOk) set(true, '说话人分离可用：App 原生（pyannote + campplus 声纹）');
        else set(false, `说话人分离不可用：${diarErr || '缺少分离模型'}`);
      } else {
        set(false, '说话人分离不可用：当前 App 内核不支持（需 0.8.0+）');
      }
      return;
    }
    if (serverMode) {
      try {
        const resp = await fetch('/api/asr-status');
        const data = await resp.json();
        const d = (data && data.diarization) || {};
        if (d.ok) set(true, '说话人分离可用：服务端 sherpa-onnx（SenseVoice + pyannote + 声纹）');
        else set(false, `说话人分离不可用：${d.error || '缺少模型或依赖（可运行 node scripts/fetch-native-assets.mjs 下载）'}`);
      } catch {
        set(false, '说话人分离不可用：检查服务端状态失败');
      }
      return;
    }
    set(false, '说话人分离不可用：纯静态网页不支持，请用 Node 服务（http://127.0.0.1:5183）或 Android App 0.8.0+');
  }

  // ── ASR 服务状态 ─────────────────────────────────────────────
  async function refreshAsrStatus() {
    if (!serverMode) {
      if (isNativeApp()) {
        const sv = getSenseVoicePlugin();
        if (sv && typeof sv.status === 'function') {
          try {
            const st = await sv.status();
            if (st && st.available !== false) {
              if (st.state === 'ready') {
                asrStatus.textContent = 'App 内置 ASR 已就绪 · SenseVoice-small（sherpa-onnx，离线）';
                asrStatus.className = 'asr-status ok';
              } else if (st.state === 'error' && st.error) {
                asrStatus.textContent = `SenseVoice 初始化失败：${st.error}`;
                asrStatus.className = 'asr-status err';
              } else {
                asrStatus.textContent = 'App 内置 ASR：SenseVoice-small（sherpa-onnx，离线；正在后台加载模型）';
                asrStatus.className = 'asr-status';
                // 后台预热：先加载好模型，首次点「听一听」不用再等
                if (typeof sv.warmup === 'function') sv.warmup().catch(() => {});
              }
              return;
            }
          } catch {}
        }
        // 没带 SenseVoice 插件的原生壳：退回包内 Whisper（若打包了）
        asrStatus.textContent = isBrowserAsrLoaded()
          ? 'App 内置 ASR 已就绪 · whisper-base（离线）'
          : 'App 内置 ASR：whisper-base 模型已打包在应用里，首次识别时加载（完全离线）';
        asrStatus.className = isBrowserAsrLoaded() ? 'asr-status ok' : 'asr-status';
        return;
      }
      if (isBrowserAsrLoaded()) {
        asrStatus.textContent = '浏览器本地 ASR 已就绪 · whisper-base（离线）';
        asrStatus.className = 'asr-status ok';
      } else if (await probeLocalWhisper()) {
        asrStatus.textContent = '浏览器本地 ASR：whisper-base 模型已随站点打包（约 77MB，首次识别时加载），全离线';
        asrStatus.className = 'asr-status';
      } else {
        asrStatus.textContent = '浏览器本地 ASR：首次使用会下载 whisper-base 模型（约 80MB，来自 hf-mirror），之后可离线使用';
        asrStatus.className = 'asr-status';
      }
      return;
    }
    try {
      const resp = await fetch('/api/asr-status');
      const data = await resp.json();
      const a = data.asr || {};
      serverAsrReady = Boolean(a.ok);
      if (a.ok) {
        asrStatus.textContent = `ASR 已就绪 · ${a.backend || 'whisper'}${a.model ? ` · ${a.model}` : ''}`;
        asrStatus.className = 'asr-status ok';
      } else {
        asrStatus.textContent = `本机 ASR 未就绪（${a.error || '未检测到服务'}）：文字留空时会改用浏览器本地 Whisper（优先用站点自带的 whisper-base，没有才联网下载）`;
        asrStatus.className = 'asr-status err';
      }
    } catch {
      serverAsrReady = false;
      asrStatus.textContent = '';
    }
  }

  // ── 运行时探测 ──────────────────────────────────────────────
  // 页面挂在 Node 服务下（有 /api/health）时：LLM 走本机 /api/llm-chat 代理绕开 CORS，ASR 优先用本机 8790。
  // 纯静态 / 手机 WebView 下没有服务：LLM 直连模型接口，ASR 用浏览器本地 Whisper。
  async function initRuntime() {
    // App（Capacitor Android）内没有 Node 服务：LLM 用 CapacitorHttp 原生请求绕开 WebView CORS；
    // 浏览器内 ASR 用包内自带模型；系统音录制走原生插件。
    if (isNativeApp()) {
      serverMode = false;
      setLLMTransport(async (cfg, system, user, opts = {}) => {
        const http = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.CapacitorHttp;
        if (!http || typeof http.post !== 'function') throw new Error('当前 App 缺少原生 HTTP 插件');
        let base = String(cfg.baseUrl || '').trim().replace(/\/+$/, '');
        if (!base) throw new Error('未填写 LLM 接口地址');
        if (!/\/chat\/completions$/.test(base)) {
          if (!/\/v\d+$/.test(base)) base += '/v1';
          base += '/chat/completions';
        }
        const body = {
          model: String(cfg.model || '').trim(),
          temperature: typeof opts.temperature === 'number' ? opts.temperature : 0.3,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        };
        if (opts.maxTokens) body.max_tokens = opts.maxTokens;
        const res = await http.post({
          url: base,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${String(cfg.apiKey || '').trim()}`,
          },
          data: body,
        });
        let payload = res && res.data;
        if (typeof payload === 'string') {
          try { payload = JSON.parse(payload); } catch {}
        }
        if (!res || !res.status || res.status < 200 || res.status >= 300) {
          const detail = payload && payload.error && payload.error.message ? payload.error.message : JSON.stringify(payload || {}).slice(0, 200);
          throw new Error(`LLM 接口返回 ${res ? res.status : '?'}：${detail}`);
        }
        const content = payload && payload.choices && payload.choices[0] && payload.choices[0].message && payload.choices[0].message.content;
        if (!content) throw new Error('模型没有返回内容');
        return content;
      });
      await refreshAsrStatus();
      await refreshMultiStatus();
      return;
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1500);
      const resp = await fetch('/api/health', { signal: controller.signal });
      clearTimeout(timer);
      if (resp.ok) {
        const j = await resp.json();
        serverMode = Boolean(j && j.ok && j.name === 'human-hear');
      }
    } catch {
      serverMode = false;
    }

    if (serverMode) {
      setLLMTransport(async (cfg, system, user, opts = {}) => {
        const resp = await fetch('/api/llm-chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            llm: cfg,
            system,
            user,
            temperature: opts.temperature,
            timeoutMs: opts.timeoutMs,
            maxTokens: opts.maxTokens,
          }),
        });
        const data = await resp.json();
        if (!resp.ok || !data.ok) throw new Error(data.error || `LLM 代理失败（${resp.status}）`);
        return data.content;
      });
    } else {
      setLLMTransport(null);
    }
    await refreshAsrStatus();
      await refreshMultiStatus();
  }

  // ── 启动 ────────────────────────────────────────────────────
  refreshEnginePill();
  renderHistory();
  setInputMode('single');
  initRuntime();
})();
