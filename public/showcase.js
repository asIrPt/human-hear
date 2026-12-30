// 居心“可”测 · 展示页脚本
// 只做三件事：把 human-hear 的真实结果渲染成首屏示例与“换一种说法”对照；
// 在“试一试”里现场跑同一套规则 / 语气模块（文字直接算，语音在本机解码成 16k 单声道后算）；
// 其余是导航高亮与滚动进度之类的小交互。

import { analyzeText } from '/lib/rules.mjs';
import { analyzeVoiceSamples } from '/lib/pipeline.mjs';

const VOICE_RATE = 16000;
const MAX_SECONDS = 180;
const MAX_FILE_BYTES = 30 * 1024 * 1024;
const MAX_TEXT = 300;

const LIK_LABEL = { high: '很可能', medium: '可能', low: '弱信号' };

const $ = (id) => document.getElementById(id);
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));
}

function fmt(value, digits = 2) {
  return Number.isFinite(value) ? String(Number(value.toFixed(digits))) : '';
}

// ── 首屏：波形 + 真实示例卡 ────────────────────────────

function buildWave() {
  const host = $('heroWave');
  if (!host) return;
  let seed = 11;
  const rand = () => {
    seed = (seed * 9301 + 49297) % 233280;
    return seed / 233280;
  };
  const count = 56;
  const frag = document.createDocumentFragment();
  for (let i = 0; i < count; i++) {
    const bar = document.createElement('i');
    const env = Math.sin((i / (count - 1)) * Math.PI);
    const height = Math.round(10 + env * 58 + rand() * 30 * (0.35 + env));
    bar.style.height = `${Math.min(112, height)}px`;
    bar.style.animationDelay = `${(-rand() * 2.4).toFixed(2)}s`;
    bar.style.animationDuration = `${(2 + rand() * 1.5).toFixed(2)}s`;
    frag.appendChild(bar);
  }
  host.appendChild(frag);
}

function renderPeek() {
  const result = analyzeText('没事，你忙吧。');
  const verdict = $('peekVerdict');
  verdict.className = `verdict ${result.level}`;
  verdict.textContent = result.verdictText;

  $('peekSubs').innerHTML = result.subtexts.slice(0, 2).map((s) => `
    <li class="peek-sub">
      <span class="lik ${esc(s.likelihood)}">${esc(LIK_LABEL[s.likelihood] || s.likelihood)}</span>
      <p>${esc(s.meaning)}</p>
    </li>`).join('');

  $('peekCues').innerHTML = result.cues.map((c) => `
    <span class="cue-chip"><b>${esc(c.group)}</b><span>${esc(c.matched.join(' / '))}</span></span>`).join('');

  $('peekReply').textContent = result.reply;
}

// ── 04 换一种说法：两边的读法都由引擎现场计算 ────────────

const SAY_PAIRS = [
  {
    bad: '改天再说吧，最近有点忙。',
    good: '这周我排满了，下周三晚上可以吗？',
    why: '“改天”没有日期，对方只能猜；给出具体时间，拒绝也拒绝得明白。',
  },
  {
    bad: '你可真行啊。',
    good: '我不太满意刚才的处理，想说说我的想法。',
    why: '“可真”配上夸奖容易被读成反话；把不满意和想说的内容直接讲出来，只留一种意思。',
  },
  {
    bad: '没事，你忙吧。',
    good: '我有点失落，等你忙完了记得找我。',
    why: '“没事”加“你忙吧”叠在一起像在退场；承认失落，再给对方一个忙完回来的台阶。',
  },
  {
    bad: '算了，当我没说。',
    good: '我刚才没表达清楚，想再认真说一次，你在听吗？',
    why: '“算了”像是把门关上；把“想再说一次”讲明白，对方才知道该接住你。',
  },
  {
    bad: '在吗？想问你个事，不知道方不方便。',
    good: '周六搬家想请你搭把手，方便的话回我一声。',
    why: '“在吗”“不知道方不方便”把正事藏在后面；先说是什么事，对方更好决定要不要接。',
  },
];

function renderSayList() {
  const host = $('sayList');
  if (!host) return;
  host.innerHTML = SAY_PAIRS.map(({ bad, good, why }) => {
    const b = analyzeText(bad);
    const g = analyzeText(good);
    const bGroups = [...new Set(b.cues.map((c) => c.group))];
    const bTop = b.subtexts[0];
    const badRead = `<b>${esc(b.verdictText)}</b>${bGroups.length ? ` · ${esc(bGroups.join('、'))}` : ''}${bTop ? `；最可能的潜台词：<b>${esc(bTop.meaning)}</b>` : ''}`;
    const goodRead = g.cues.length
      ? `<b>${esc(g.verdictText)}</b> · 信号分 ${esc(g.score)}（${esc(g.cues.map((c) => c.label).join('、'))}）`
      : `<b>${esc(g.verdictText)}</b> · 信号分 ${esc(g.score)}`;
    return `
      <article class="say-row">
        <div class="say-cell bad">
          <p class="say-k">容易被误读</p>
          <p class="say-text">“${esc(bad)}”</p>
          <p class="say-read">引擎读到：${badRead}</p>
        </div>
        <div class="say-arrow" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h13M13 6l6 6-6 6"/></svg>
        </div>
        <div class="say-cell good">
          <p class="say-k">换一种说法</p>
          <p class="say-text">“${esc(good)}”</p>
          <p class="say-read">引擎读到：${goodRead}</p>
          <p class="say-why">${esc(why)}</p>
        </div>
      </article>`;
  }).join('');
}

// ── 03 试一试 ──────────────────────────────────────────

const demoText = $('demoText');
const demoCount = $('demoCount');
const demoSamples = $('demoSamples');
const demoAudio = $('demoAudio');
const attachLabel = $('attachLabel');
const removeAudioBtn = $('removeAudio');
const demoPlayer = $('demoPlayer');
const demoError = $('demoError');
const analyzeBtn = $('analyzeBtn');
const clearBtn = $('clearBtn');
const resultRegion = $('resultRegion');

const voiceState = { samples: null, duration: 0, name: '', url: '' };
let debounceTimer = 0;

function updateCount() {
  const len = [...demoText.value].length;
  demoCount.textContent = `${len} / ${MAX_TEXT} 字`;
}

function syncChips() {
  const current = demoText.value.trim();
  demoSamples.querySelectorAll('.chip').forEach((chip) => {
    chip.setAttribute('aria-pressed', chip.dataset.text === current ? 'true' : 'false');
  });
}

function showError(message) {
  if (!message) {
    demoError.hidden = true;
    demoError.textContent = '';
    return;
  }
  demoError.hidden = false;
  demoError.textContent = message;
}

function renderEmpty() {
  resultRegion.innerHTML = `
    <div class="card-empty">
      <p class="empty-k">提示卡</p>
      <h3>写一句话，或者加一段语音</h3>
      <p>结果会显示在这里：有没有别的意思、可能是什么、凭哪些线索。</p>
    </div>`;
}

function proseSection(result) {
  const p = result.prosody;
  if (!p) return '';
  const rate = p.speechRate || {};
  const pa = p.pauses || {};
  const pitch = p.pitch || {};
  const loud = p.loudness || {};
  const emphasis = Array.isArray(p.emphasis) ? p.emphasis : [];

  const rateText = rate.perSecSpeaking != null
    ? `${fmt(rate.perSecSpeaking, 2)} 字/秒（发声段内，共 ${p.characters} 字）`
    : '未填文字，无法计算';
  const leadText = pa.leadingSec >= 0.8 ? ` · 开口前 ${fmt(pa.leadingSec, 2)} 秒` : '';
  const pauseText = `${pa.count ?? 0} 次 · 共 ${fmt(pa.totalSec, 2) || '0'} 秒（占 ${Math.round((pa.ratio || 0) * 100)}%）· 最长 ${fmt(pa.longestSec, 2) || '0'} 秒${leadText}`;
  const pitchText = pitch.variabilitySemitones != null
    ? `±${fmt(pitch.variabilitySemitones, 1)} 半音${pitch.medianNote ? ` · 中位 ${pitch.medianNote}` : ''}`
    : '未检测到清晰音高';
  const tailText = pitch.tailDeltaSemitones != null
    ? `${pitch.tailDeltaSemitones > 0 ? '+' : ''}${fmt(pitch.tailDeltaSemitones, 1)} 半音`
    : '—';
  const loudText = `${loud.trend || '未知'}${loud.meanDb != null ? ` · 平均 ${fmt(loud.meanDb, 1)} dB` : ''}`;
  const emText = emphasis.length
    ? emphasis.map((e) => `第 ${fmt(e.start, 1)} 秒`).join('、')
    : '无明显重音';

  const rows = [
    ['语速', rateText],
    ['停顿', pauseText],
    ['音高起伏', pitchText],
    ['句尾走向（最后 0.4 秒）', tailText],
    ['音量走势', loudText],
    ['重音', emText],
  ];

  return `
    <section class="block">
      <h3 class="block-title">语气测量 <small>来自这段声音的原始读数</small></h3>
      <dl class="pros">
        ${rows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}
      </dl>
      ${contourFigure(p)}
    </section>`;
}

function contourFigure(p) {
  const contour = Array.isArray(p.contour) ? p.contour : [];
  const segs = [];
  let cur = [];
  for (const pt of contour) {
    if (pt && pt.midi != null) cur.push(pt);
    else if (cur.length) { segs.push(cur); cur = []; }
  }
  if (cur.length) segs.push(cur);

  const drawable = segs.filter((s) => s.length > 1);
  if (!drawable.length) return '';

  const all = drawable.flat();
  const W = 320;
  const H = 62;
  const PAD = 6;
  let lo = Math.min(...all.map((q) => q.midi));
  let hi = Math.max(...all.map((q) => q.midi));
  if (hi - lo < 1) { hi += 0.5; lo -= 0.5; }
  const t0 = contour[0].t;
  const total = Math.max((contour[contour.length - 1].t || 0) - t0, 0.001);
  const px = (t) => PAD + ((t - t0) / total) * (W - PAD * 2);
  const py = (m) => H - PAD - ((m - lo) / (hi - lo)) * (H - PAD * 2);
  const paths = drawable
    .map((s) => s.map((q, i) => `${i ? 'L' : 'M'}${px(q.t).toFixed(1)} ${py(q.midi).toFixed(1)}`).join(' '))
    .map((d) => `<path d="${d}" fill="none" stroke="#b45309" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>`)
    .join('');

  return `
    <figure class="contour">
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="这段语音的音高轮廓">${paths}</svg>
      <figcaption>音高轮廓 · 共 ${esc(fmt(p.durationSec, 1) || '—')} 秒 · 纵轴为音高，断口是清音或静音帧</figcaption>
    </figure>`;
}

function renderResult(result, modeLabel) {
  const subs = result.subtexts || [];
  const cues = result.cues || [];
  const softeners = result.softeners || [];
  const scoreLeft = Math.max(2, Math.min(98, (Number(result.score) || 0) * 10));

  const subsHtml = subs.length
    ? `<ul class="subs">${subs.map((s) => `
        <li class="sub">
          <span class="lik ${esc(s.likelihood)}">${esc(LIK_LABEL[s.likelihood] || s.likelihood)}</span>
          <div>
            <p class="sub-meaning">${esc(s.meaning)}</p>
            <p class="sub-why">依据：${esc(s.why)}</p>
          </div>
        </li>`).join('')}</ul>`
    : '<p class="none-note">没有发现明显的潜台词，听起来就是字面意思。</p>';

  const cuesHtml = cues.length
    ? `<ul class="cues">${cues.map((c) => `
        <li>
          <div class="cue-head">
            <span class="cue-group">${esc(c.group)}</span>
            <span class="cue-label">${esc(c.label)}</span>
            <span class="cue-hit">${c.matched.map((m) => `<mark>${esc(m)}</mark>`).join('')}</span>
          </div>
          <p class="cue-note">${esc(c.note)}</p>
        </li>`).join('')}</ul>`
    : '';

  const softHtml = softeners.length
    ? `<section class="block">
        <h3 class="block-title">缓和信号 <small>不计入可疑分，说明对方在放软语气</small></h3>
        <ul class="softs">${softeners.map((s) => `
          <li><span class="soft-tag">${esc(s.label)}</span>${esc(s.note)}</li>`).join('')}</ul>
      </section>`
    : '';

  resultRegion.innerHTML = `
    <article class="card">
      <div class="card-top">
        <span class="card-mode">${esc(modeLabel)}</span>
        <div class="card-meta">
          <span class="score">信号分 <b>${esc(result.score)}</b></span>
          <span class="verdict ${esc(result.level)}">${esc(result.verdictText)}</span>
        </div>
      </div>
      ${result.text ? `<p class="card-quote">“${esc(result.text)}”</p>` : ''}
      <div class="meter" aria-hidden="true"><span style="left:${scoreLeft}%"></span></div>
      <p class="meter-scale" aria-hidden="true"><span>像字面</span><span>≥ 2.5 可能另有所指</span><span>≥ 4.6 很可能另有意思</span></p>
      <p class="card-summary">${esc(result.summary)}</p>

      <section class="block">
        <h3 class="block-title">居心“可”测 <small>最多三条，按可能性排序</small></h3>
        ${subsHtml}
      </section>

      ${cuesHtml ? `<section class="block">
        <h3 class="block-title">线索 <small>凭什么这样读</small></h3>
        ${cuesHtml}
      </section>` : ''}

      ${softHtml}
      ${proseSection(result)}

      ${result.reply ? `<section class="block">
        <h3 class="block-title">如果对方这样说，你可以这样回</h3>
        <p class="reply">${esc(result.reply)}</p>
      </section>` : ''}

      <p class="card-foot">${esc(result.tip)} 以上由浏览器里的规则与语气模块现场计算，和 human-hear 分析台是同一套代码。</p>
    </article>`;
}

function analyze({ scroll = false } = {}) {
  const text = demoText.value.trim();
  const hasVoice = Boolean(voiceState.samples);
  if (!text && !hasVoice) {
    showError('');
    renderEmpty();
    return;
  }
  let result;
  try {
    result = hasVoice ? analyzeVoiceSamples(voiceState.samples, { text }) : analyzeText(text);
  } catch (err) {
    showError(`这次没算出来：${err.message || err}`);
    return;
  }
  showError('');
  const modeLabel = hasVoice
    ? (text ? '提示卡 · 语音 + 文字' : '提示卡 · 只看语音')
    : '提示卡 · 文字';
  renderResult(result, modeLabel);

  if (scroll && window.matchMedia('(max-width: 1020px)').matches) {
    resultRegion.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
  }
}

// ── 语音：本机解码成 16k 单声道 Float32（与 app.js 同一做法）──

function decodeToSamples(file) {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return Promise.reject(new Error('这个浏览器不支持 Web Audio'));
  const ctx = new Ctx();
  return file.arrayBuffer()
    .then((arrayBuffer) => new Promise((resolve, reject) => {
      // 老式回调签名与新式 Promise 签名都兼容
      let settled = false;
      try {
        const maybe = ctx.decodeAudioData(
          arrayBuffer,
          (b) => { if (!settled) { settled = true; resolve(b); } },
          (e) => { if (!settled) { settled = true; reject(e || new Error('decode failed')); } },
        );
        if (maybe && typeof maybe.then === 'function') {
          maybe.then((b) => { if (!settled) { settled = true; resolve(b); } })
            .catch((e) => { if (!settled) { settled = true; reject(e); } });
        }
      } catch (e) {
        reject(e);
      }
    }))
    .then((buf) => {
      try { ctx.close && ctx.close(); } catch { /* ignore */ }
      const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      if (!Offline) throw new Error('这个浏览器不支持离线重采样');
      const length = Math.max(1, Math.ceil(buf.duration * VOICE_RATE));
      const offline = new Offline(1, length, VOICE_RATE);
      const src = offline.createBufferSource();
      src.buffer = buf;
      src.connect(offline.destination);
      src.start(0);
      return offline.startRendering().then((rendered) => ({
        samples: rendered.getChannelData(0),
        duration: buf.duration,
      }));
    });
}

function resetVoice() {
  if (voiceState.url) {
    try { URL.revokeObjectURL(voiceState.url); } catch { /* ignore */ }
  }
  voiceState.samples = null;
  voiceState.duration = 0;
  voiceState.name = '';
  voiceState.url = '';
  demoPlayer.pause();
  demoPlayer.removeAttribute('src');
  demoPlayer.hidden = true;
  removeAudioBtn.hidden = true;
  attachLabel.textContent = '加一段语音（可选）';
}

async function handleAudioFile(file) {
  showError('');
  attachLabel.textContent = '正在本机解码…';
  try {
    if (file.size > MAX_FILE_BYTES) throw new Error('文件超过 30 MB');
    const { samples, duration } = await decodeToSamples(file);
    if (duration > MAX_SECONDS + 0.05) {
      throw new Error(`这段有 ${Math.round(duration)} 秒，展示页只处理 3 分钟以内的片段`);
    }
    resetVoice();
    const url = URL.createObjectURL(file);
    voiceState.samples = samples;
    voiceState.duration = duration;
    voiceState.name = file.name;
    voiceState.url = url;
    demoPlayer.src = url;
    demoPlayer.hidden = false;
    attachLabel.textContent = `已加语音：${file.name}`;
    removeAudioBtn.hidden = false;
    analyze({ scroll: true });
  } catch (err) {
    resetVoice();
    showError(`这段音频没读出来：${err.message || err}。换一段 wav / mp3 / m4a 再试试。`);
  } finally {
    demoAudio.value = '';
  }
}

function bindDemo() {
  updateCount();
  syncChips();

  demoText.addEventListener('input', () => {
    updateCount();
    syncChips();
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => analyze(), 160);
  });

  demoText.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      clearTimeout(debounceTimer);
      analyze({ scroll: true });
    }
  });

  demoSamples.querySelectorAll('.chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      clearTimeout(debounceTimer);
      demoText.value = chip.dataset.text || '';
      updateCount();
      syncChips();
      analyze({ scroll: true });
    });
  });

  analyzeBtn.addEventListener('click', () => {
    clearTimeout(debounceTimer);
    analyze({ scroll: true });
  });

  clearBtn.addEventListener('click', () => {
    clearTimeout(debounceTimer);
    demoText.value = '';
    resetVoice();
    updateCount();
    syncChips();
    showError('');
    renderEmpty();
    demoText.focus();
  });

  demoAudio.addEventListener('change', () => {
    const file = demoAudio.files && demoAudio.files[0];
    if (file) handleAudioFile(file);
  });

  removeAudioBtn.addEventListener('click', () => {
    clearTimeout(debounceTimer);
    resetVoice();
    analyze();
  });

  // 带语音示例：文字框已有句子时直接点“读一读”就能把语音和文字一起算
  demoText.value = '没事，你忙吧。';
  updateCount();
  syncChips();
  analyze();
}

// ── 导航：滚动态 + 当前分区高亮 ─────────────────────────

function bindNav() {
  const nav = $('nav');
  const links = Array.from(document.querySelectorAll('[data-nav]'));
  const onScroll = () => nav.classList.toggle('scrolled', window.scrollY > 8);
  onScroll();
  window.addEventListener('scroll', onScroll, { passive: true });

  if (!('IntersectionObserver' in window)) return;
  const map = new Map(links.map((a) => [a.dataset.nav, a]));
  const visible = new Map();
  const io = new IntersectionObserver((entries) => {
    for (const entry of entries) visible.set(entry.target.id, entry.isIntersecting);
    let current = '';
    for (const id of ['reads', 'voice', 'try', 'say']) {
      if (visible.get(id)) { current = id; break; }
    }
    links.forEach((a) => a.classList.toggle('active', a.dataset.nav === current && Boolean(map.get(current))));
  }, { rootMargin: '-40% 0px -52% 0px', threshold: 0 });
  ['reads', 'voice', 'try', 'say'].forEach((id) => {
    const el = $(id);
    if (el) io.observe(el);
  });
}

buildWave();
renderPeek();
renderSayList();
bindDemo();
bindNav();
