// LLM 增强层：把文本 + 规则线索交给 OpenAI 兼容接口，让它产出一张"言外之意提示卡"。
// 关键约束：只做提示，必须给依据，不过度解读，输出严格 JSON。

const SYSTEM_PROMPT = `你是一个中文语用提示助手，名字叫 human-hear。你的唯一任务是：判断用户发来的一句话是否"可能另有意思"（言外之意），并给出提示。

工作规则：
1. 只做提示，不做断定。不要断言对方"在PUA""在撒谎""不爱你"这类读心结论。
2. 每个可能的潜台词都必须有依据（用词、句式、标点、语气），依据不足就降低可能性或直接说像字面意思。
3. 可能只是字面意思时，要老实说像字面意思，不要硬凑潜台词。潜台词最多 3 条，按可能性从高到低排。
4. 如果这句话明显是反讽、婉拒、敷衍、委屈、试探、施压、愧疚引导，要指出是哪一种。
5. 回复建议要具体、口语化、一句话以内，是"用户可以对对方说的话"。
6. 如果规则引擎给出了线索，可以参考但不要被它绑架；线索不对可以忽略。
7. 如果提供了【语气测量】，要把语速、停顿、音高起伏、句尾走向、音量变化当作"听到的语气"一起判断，并在 why 里点出对应的语气依据（例如"句尾上扬""停顿偏长"）。只有语气没有文字时，也要能给出判断。

只输出一个 JSON 对象，不要 markdown 代码块，不要任何解释文字。字段如下：
{
  "level": "high" | "medium" | "low",
  "verdictText": "很可能另有意思" | "可能另有所指" | "听起来像字面意思",
  "literal": "这句话的字面意思，一句话",
  "summary": "一句话总结你的判断，不超过 50 字",
  "subtexts": [
    { "meaning": "可能的潜台词，不超过 30 字", "likelihood": "high" | "medium" | "low", "why": "依据，不超过 40 字" }
  ],
  "reply": "一句回复建议，不超过 40 字",
  "note": "可选：一句重要提醒，没有就空字符串"
}`;

function buildUserPrompt(text, rules, context = '') {
  const cues = rules.cues.length
    ? rules.cues.map((c) => `- ${c.group} / ${c.label}：命中「${c.matched.join('」「')}」`).join('\n')
    : '（规则引擎没有发现明显信号）';
  const soft = rules.softeners.length
    ? rules.softeners.map((s) => `- ${s.label}`).join('\n')
    : '（无）';
  const prosodyBlock = rules.prosodyText
    ? `\n\n【语气测量】（来自语音，不是猜测：语速、停顿、音高、音量）\n${rules.prosodyText}`
    : '';
  const contextBlock = context
    ? `\n\n【上文】（同一聊天里紧挨着的前几条，只作参考，不要分析上文本身）\n${context}`
    : '';
  const textBlock = text || '（对方的话没有转写成文字，只有语气）';
  return `请分析下面这段话是否可能另有意思。

【原句】
${textBlock}

【规则引擎线索】
${cues}

【缓和信号】
${soft}${prosodyBlock}${contextBlock}`;
}

function normalizeBaseUrl(url) {
  let u = String(url || '').trim();
  if (!u) return '';
  u = u.replace(/\/+$/, '');
  if (!/\/v\d+$/.test(u) && !/\/chat\/completions$/.test(u)) u += '/v1';
  return u;
}

function endpoint(baseUrl) {
  const u = normalizeBaseUrl(baseUrl);
  if (!u) return '';
  return /\/chat\/completions$/.test(u) ? u : `${u}/chat/completions`;
}

function parseJsonLoose(content) {
  let s = String(content || '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) throw new Error('模型没有返回 JSON');
  return JSON.parse(s.slice(start, end + 1));
}

const LEVEL_TEXT = { high: '很可能另有意思', medium: '可能另有所指', low: '听起来像字面意思' };

export async function analyzeWithLLM(text, rules, cfg, context = '') {
  const url = endpoint(cfg.baseUrl);
  const apiKey = String(cfg.apiKey || '').trim();
  const model = String(cfg.model || '').trim();
  if (!url) throw new Error('未填写 LLM 接口地址');
  if (!apiKey) throw new Error('未填写 API Key');
  if (!model) throw new Error('未填写模型名');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45000);
  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.3,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: buildUserPrompt(text, rules, context) },
        ],
      }),
      signal: controller.signal,
    });
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('LLM 请求超时（45 秒）');
    throw new Error(`LLM 请求失败：${err.message}`);
  } finally {
    clearTimeout(timer);
  }

  const rawBody = await resp.text();
  if (!resp.ok) {
    let detail = rawBody.slice(0, 300);
    try {
      const j = JSON.parse(rawBody);
      detail = j?.error?.message || j?.message || detail;
    } catch {}
    throw new Error(`LLM 接口返回 ${resp.status}：${detail}`);
  }

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    throw new Error('LLM 接口返回的不是 JSON');
  }
  const content = payload?.choices?.[0]?.message?.content;
  if (!content) throw new Error('LLM 没有返回内容');

  const parsed = parseJsonLoose(content);
  return sanitize(parsed);
}

function sanitize(obj) {
  const level = ['high', 'medium', 'low'].includes(obj.level) ? obj.level : 'medium';
  // verdictText 一律按 level 映射，不采用模型自己写的文案，避免 high 配「听起来像字面意思」这类错位
  const subtexts = Array.isArray(obj.subtexts)
    ? obj.subtexts
        .filter((s) => s && typeof s.meaning === 'string' && s.meaning.trim())
        .slice(0, 3)
        .map((s) => ({
          meaning: String(s.meaning).trim().slice(0, 80),
          likelihood: ['high', 'medium', 'low'].includes(s.likelihood) ? s.likelihood : 'medium',
          why: String(s.why || '').trim().slice(0, 120),
        }))
    : [];
  return {
    level,
    verdictText: LEVEL_TEXT[level],
    literal: String(obj.literal || '').trim().slice(0, 120),
    summary: String(obj.summary || '').trim().slice(0, 120),
    subtexts,
    reply: String(obj.reply || '').trim().slice(0, 120),
    note: String(obj.note || '').trim().slice(0, 160),
  };
}

export async function testLLM(cfg) {
  const url = endpoint(cfg.baseUrl);
  const apiKey = String(cfg.apiKey || '').trim();
  const model = String(cfg.model || '').trim();
  if (!url) throw new Error('未填写 LLM 接口地址');
  if (!apiKey) throw new Error('未填写 API Key');
  if (!model) throw new Error('未填写模型名');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        max_tokens: 8,
        messages: [{ role: 'user', content: '只回复两个字：正常' }],
      }),
      signal: controller.signal,
    });
    const raw = await resp.text();
    if (!resp.ok) {
      let detail = raw.slice(0, 200);
      try {
        const j = JSON.parse(raw);
        detail = j?.error?.message || j?.message || detail;
      } catch {}
      throw new Error(`接口返回 ${resp.status}：${detail}`);
    }
    const j = JSON.parse(raw);
    const msg = j?.choices?.[0]?.message?.content ?? '';
    return { ok: true, model, reply: String(msg).slice(0, 40) };
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('连接超时（20 秒）');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// 把 LLM 结果与规则结果合并成最终卡片
export function mergeResults(rules, llm) {
  // 模型给了合法结果就以模型为准：潜台词为空就保持为空（不论 low 还是 medium），不回填规则候选
  return {
    ...rules,
    source: 'rules+llm',
    level: llm.level,
    verdictText: llm.verdictText || LEVEL_TEXT[llm.level],
    summary: llm.summary || (llm.level === 'low' ? '模型判断这句话听起来就是字面意思。' : rules.summary),
    literal: llm.literal || rules.literal,
    subtexts: llm.subtexts,
    reply: llm.reply,
    llmNote: llm.note || '',
  };
}

// ── 聊天记录概览（LLM）────────────────────────────────────────────────

const OVERVIEW_PROMPT = `你是一个中文聊天记录提示助手（human-hear）。用户会给你一段群聊/对话记录，每行格式：
[序号] 昵称(时间): 内容 ⟨规则提示：level·信号名、信号名⟩
行尾的「规则提示」来自本地规则引擎，只是线索，可能误报。

请输出一份"居心可测"式的聊天概览：只做提示、不下定论，不给人贴人格标签，不猜测心理疾病。
只输出一个 JSON 对象，不要 markdown 代码块，不要解释文字：
{
  "overview": "整体发生了什么、气氛如何，2~3 句，不超过 120 字",
  "mood": "整体气氛，几个词，不超过 20 字",
  "dynamics": [
    { "speaker": "记录里出现过的昵称", "note": "这个人在对话里呈现的状态或角色，一句话，不超过 40 字，要有依据口吻（如'多次只回单字'），拿不准就写拿不准" }
  ],
  "keyIndices": [最值得留意的消息序号（方括号里的数字），最多 6 个],
  "advice": "给用户的一句可操作建议，不超过 50 字"
}
dynamics 每人最多一条；不能编造记录里没出现的昵称。`;

async function chatCompletion(cfg, systemPrompt, userPrompt, { temperature = 0.3, timeoutMs = 60000, maxTokens } = {}) {
  const url = endpoint(cfg.baseUrl);
  const apiKey = String(cfg.apiKey || '').trim();
  const model = String(cfg.model || '').trim();
  if (!url) throw new Error('未填写 LLM 接口地址');
  if (!apiKey) throw new Error('未填写 API Key');
  if (!model) throw new Error('未填写模型名');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        temperature,
        ...(maxTokens ? { max_tokens: maxTokens } : {}),
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
      signal: controller.signal,
    });
  } catch (err) {
    if (err.name === 'AbortError') throw new Error(`LLM 请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
    throw new Error(`LLM 请求失败：${err.message}`);
  } finally {
    clearTimeout(timer);
  }

  const rawBody = await resp.text();
  if (!resp.ok) {
    let detail = rawBody.slice(0, 300);
    try {
      const j = JSON.parse(rawBody);
      detail = j?.error?.message || j?.message || detail;
    } catch {}
    throw new Error(`LLM 接口返回 ${resp.status}：${detail}`);
  }
  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    throw new Error('LLM 接口返回的不是 JSON');
  }
  const content = payload?.choices?.[0]?.message?.content;
  if (!content) throw new Error('LLM 没有返回内容');
  return content;
}

function sanitizeOverview(obj, count) {
  const str = (v, n) => String(v || '').trim().slice(0, n);
  const dynamics = Array.isArray(obj.dynamics)
    ? obj.dynamics
        .filter((d) => d && typeof d.speaker === 'string' && d.speaker.trim() && typeof d.note === 'string' && d.note.trim())
        .slice(0, 30)
        .map((d) => ({ speaker: d.speaker.trim().slice(0, 24), note: d.note.trim().slice(0, 80) }))
    : [];
  const keyIndices = Array.isArray(obj.keyIndices)
    ? [...new Set(obj.keyIndices.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0 && n < count))].slice(0, 6)
    : [];
  return {
    overview: str(obj.overview, 240),
    mood: str(obj.mood, 30),
    dynamics,
    keyIndices,
    advice: str(obj.advice, 100),
  };
}

/**
 * 聊天记录整体概览：≤200 条通常一次请求；文本超长时按字符预算分块，再合并各块结果。
 */
export async function chatOverview(messages, cfg) {
  const MAX_CHARS = 12000;
  const chunks = [];
  let cur = [];
  let curLen = 0;
  for (const m of messages) {
    const hint =
      m.score > 0 && m.cues && m.cues.length
        ? ` ⟨规则提示：${m.level}·${m.cues
            .slice(0, 2)
            .map((c) => c.label)
            .join('、')}⟩`
        : '';
    const line = `[${m.i}] ${m.sender}${m.time ? `(${m.time})` : ''}: ${String(m.text).replace(/\s+/g, ' ').slice(0, 400)}${hint}`;
    if (curLen + line.length > MAX_CHARS && cur.length) {
      chunks.push(cur);
      cur = [];
      curLen = 0;
    }
    cur.push(line);
    curLen += line.length + 1;
  }
  if (cur.length) chunks.push(cur);

  const parts = [];
  let lastError = '';
  for (const chunk of chunks) {
    try {
      const content = await chatCompletion(cfg, OVERVIEW_PROMPT, chunk.join('\n'), { temperature: 0.3, timeoutMs: 60000 });
      parts.push(sanitizeOverview(parseJsonLoose(content), messages.length));
    } catch (err) {
      lastError = err.message || String(err);
    }
  }
  if (!parts.length) throw new Error(lastError || '模型没有返回可用的概览');
  if (parts.length === 1) return parts[0];

  // 多块合并：概览拼起来、同一人的 note 合并、关键序号去重、建议取第一条
  const dynMap = new Map();
  const keySet = new Set();
  for (const p of parts) {
    for (const d of p.dynamics) {
      dynMap.set(d.speaker, dynMap.has(d.speaker) ? `${dynMap.get(d.speaker)}；${d.note}` : d.note);
    }
    for (const k of p.keyIndices) keySet.add(k);
  }
  return {
    overview: parts
      .map((p) => p.overview)
      .filter(Boolean)
      .join(' ')
      .slice(0, 400),
    mood: parts
      .map((p) => p.mood)
      .filter(Boolean)
      .join(' / ')
      .slice(0, 30),
    dynamics: [...dynMap.entries()].map(([speaker, note]) => ({ speaker, note: note.slice(0, 120) })),
    keyIndices: [...keySet].sort((a, b) => a - b).slice(0, 6),
    advice: parts.map((p) => p.advice).find(Boolean) || '',
  };
}
