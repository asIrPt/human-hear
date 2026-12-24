// 聊天记录分析（≤200 条）：解析成消息 → 逐条规则 + 上下文修正 → 说话人聚合 → 关键片段。
// 纯规则路径不依赖 LLM；LLM 精判与整体概览由 server.mjs 调用 lib/llm.mjs 后合并回来。

import { analyzeText, composeResult } from './rules.mjs';

export const MAX_CHAT_MESSAGES = 200;

/** 上一句带这些组的情绪时，后面的短回复分量上调 */
const TENSE_GROUPS = new Set(['不满', '施压', '反讽', '委屈']);

const truncate = (s, n) => {
  const arr = [...String(s ?? '')];
  return arr.length > n ? arr.slice(0, n).join('') + '…' : arr.join('');
};
const round1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : 0);

function cleanSender(raw) {
  let s = String(raw || '').trim();
  s = s.replace(/\(\d+\)\s*$/, '').replace(/（\d+）\s*$/, '');
  s = s.replace(/[：:]\s*$/, '').trim();
  return s.slice(0, 24) || '未知';
}

function normTime(t) {
  return String(t || '')
    .replace(/年/g, '-')
    .replace(/月/g, '-')
    .replace(/日/g, '')
    .replace(/[／]/g, '/')
    .replace(/\s+/g, ' ')
    .trim();
}

const TIME = String.raw`\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?`;
const SHORT_TIME = String.raw`\d{1,2}:\d{2}(?::\d{2})?`;
const isName = (s) => {
  const name = String(s || '').trim();
  return name.length >= 1 && name.length <= 20 && !/[。！？!?，,、；;：:\/@]/.test(name) && !/^https?$/i.test(name) && !/^\d+$/.test(name);
};

/**
 * 解析常见聊天记录文本为 [{sender, time, text}]。
 * 支持：
 *   - 2024-05-01 21:03:12 张三(123456)   （QQ 导出：时间在前，内容在下一行）
 *   - 张三 2024-05-01 21:03:12           （微信导出：昵称在前）
 *   - [21:03] 张三：内容 / 2024-05-01 21:03 张三: 内容
 *   - 张三：内容 / 张三: 内容
 * 无法匹配到任何说话人的行会被忽略（如标题、日期分隔行）。
 */
export function parseChat(raw) {
  const lines = String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim());

  const messages = [];
  let current = null;
  const flush = () => {
    if (current) {
      const text = current.lines.join('\n').trim();
      if (text) messages.push({ sender: cleanSender(current.sender), time: current.time || '', text });
      current = null;
    }
  };

  for (const line of lines) {
    if (!line) continue;

    // 日期分隔线 / 系统提示（如 "——— 2024-05-01 ———"、"以上是历史消息"）
    if (/^[-=—─━\s\d年月日/:]+$/.test(line)) {
      flush();
      continue;
    }

    let m;

    // 1) 2024-05-01 21:03:12 张三(123456)  —— 整行只有时间和昵称
    if ((m = line.match(new RegExp(`^(${TIME})\\s+(.{1,30}?)(?:\\(\\d+\\)|（\\d+）)?$`)))) {
      const name = m[2].trim();
      if (isName(name)) {
        flush();
        current = { sender: name, time: normTime(m[1]), lines: [] };
        continue;
      }
    }

    // 2) 张三 2024-05-01 21:03:12 / 张三 21:03:12 —— 昵称在前、时间在后，整行只有这两样
    if ((m = line.match(new RegExp(`^(.{1,30}?)\\s+(?:(${TIME})|(${SHORT_TIME}))$`)))) {
      const name = m[1].replace(/\(\d+\)\s*$/, '').trim();
      if (isName(name)) {
        flush();
        current = { sender: name, time: normTime(m[2] || m[3]), lines: [] };
        continue;
      }
    }

    // 3) [时间] 张三：内容  /  2024-05-01 21:03 张三: 内容（时间和昵称在同一行）
    if ((m = line.match(new RegExp(`^\\[?(?:(${TIME})\\s+)?(${SHORT_TIME})\\]?\\s+([^\\s：:]{1,20})[：:]\\s*(.*)$`)))) {
      const name = m[3];
      if (isName(name)) {
        flush();
        messages.push({ sender: cleanSender(name), time: normTime(m[1] || m[2]), text: m[4].trim() });
        continue;
      }
    }
    if ((m = line.match(new RegExp(`^\\[(${TIME})\\]\\s*([^\\s：:]{1,20})[：:]\\s*(.*)$`)))) {
      const name = m[2];
      if (isName(name)) {
        flush();
        messages.push({ sender: cleanSender(name), time: normTime(m[1]), text: m[3].trim() });
        continue;
      }
    }

    // 4) 张三：内容 / 张三: 内容
    if ((m = line.match(/^([^\s：:]{1,20})[：:]\s*(.*)$/))) {
      const name = m[1];
      if (isName(name)) {
        flush();
        messages.push({ sender: cleanSender(name), time: '', text: m[2].trim() });
        continue;
      }
    }

    // 多行消息的续行
    if (current) current.lines.push(line);
  }
  flush();

  // 过滤纯占位（[图片] 等无文字内容）之外的空消息
  return messages.filter((m) => m.text.trim());
}

function topEntries(counts, n) {
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, n);
}

/**
 * 给已分析好的消息重新聚合说话人与关键片段（LLM 精判改了 level 之后也可以再调一次）。
 */
export function summarizeChat(messages) {
  const speakerMap = new Map();
  for (const r of messages) {
    let s = speakerMap.get(r.sender);
    if (!s) {
      s = {
        name: r.sender,
        count: 0,
        chars: 0,
        high: 0,
        medium: 0,
        low: 0,
        scoreSum: 0,
        mentionsGiven: 0,
        mentionsReceived: 0,
        groupCounts: {},
        labelCounts: {},
      };
      speakerMap.set(r.sender, s);
    }
    s.count += 1;
    s.chars += [...r.text].length;
    s[r.level] = (s[r.level] || 0) + 1;
    s.scoreSum += r.score || 0;
    s.mentionsGiven += (r.mentions || []).length;
    for (const c of r.cues || []) {
      s.groupCounts[c.group] = (s.groupCounts[c.group] || 0) + 1;
      s.labelCounts[c.label] = (s.labelCounts[c.label] || 0) + 1;
    }
  }
  // @ 被提及次数
  for (const r of messages) {
    for (const mn of r.mentions || []) {
      for (const name of speakerMap.keys()) {
        if (name === mn || name.startsWith(mn) || mn.startsWith(name)) speakerMap.get(name).mentionsReceived += 1;
      }
    }
  }

  const speakers = [...speakerMap.values()]
    .map((s) => ({
      name: s.name,
      count: s.count,
      chars: s.chars,
      high: s.high,
      medium: s.medium,
      low: s.low,
      avgScore: round1(s.scoreSum / Math.max(1, s.count)),
      mentionsGiven: s.mentionsGiven,
      mentionsReceived: s.mentionsReceived,
      topGroups: topEntries(s.groupCounts, 3).map(([group, count]) => ({ group, count })),
      topLabels: topEntries(s.labelCounts, 4).map(([label, count]) => ({ label, count })),
    }))
    .sort((a, b) => b.count - a.count);

  const highlights = messages
    .filter((r) => (r.score || 0) > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .sort((a, b) => a.i - b.i)
    .map((r) => ({
      i: r.i,
      score: r.score,
      level: r.level,
      verdictText: r.verdictText,
      sender: r.sender,
      time: r.time,
      text: r.text,
      summary: r.summary,
      subtexts: (r.subtexts || []).slice(0, 2),
      cues: (r.cues || []).map((c) => ({ group: c.group, label: c.label, matched: c.matched })),
      reply: r.reply,
      refined: Boolean(r.refined),
      prev:
        r.i > 0 && messages[r.i - 1]
          ? { sender: messages[r.i - 1].sender, text: truncate(messages[r.i - 1].text, 60) }
          : null,
    }));

  return { speakers, highlights };
}

/**
 * 主入口（纯规则）：原始文本 → 完整聊天分析结果。
 */
export function analyzeChat(raw) {
  const parsed = parseChat(raw);
  const messages = [];

  for (let i = 0; i < parsed.length; i++) {
    const msg = parsed[i];
    const base = analyzeText(msg.text);
    const cues = base.cues.map((c) => ({ ...c }));
    const prev = i > 0 ? messages[i - 1] : null;
    const contextNotes = [];

    // @ 提及
    const mentions = [...msg.text.matchAll(/@([^\s@,，。:：]{1,16})/g)].map((m) => m[1]);

    // 短回复要结合上文：上一句带情绪 → 分量上调；上一句语气正常 → 下调
    const shortIdx = cues.findIndex((c) => c.id === 'short-reply');
    if (shortIdx >= 0 && prev && prev.sender !== msg.sender) {
      const prevTense = prev.level === 'high' || (prev.cues || []).some((c) => TENSE_GROUPS.has(c.group));
      if (prevTense) {
        cues.push({
          id: 'short-after-tense',
          group: '语境',
          label: '紧张语境下的短回复',
          matched: [`上一句：${prev.sender}「${truncate(prev.text, 14)}」`],
          note: '上一句本身已经带情绪（不满 / 施压 / 反讽 / 委屈），这时候只回一两个字，更像是冷淡、回避或不想接话。',
          subtext: '在对方带情绪之后只回一两个字，可能是冷淡、回避，或者不欢而散',
          likelihood: 'medium',
          weight: 2.2,
          reply: '对方在气头上时别用单字回应，多解释一句，或者直接问清楚。',
        });
        contextNotes.push('上一句带情绪，这条短回复的分量上调');
      } else {
        cues[shortIdx] = {
          ...cues[shortIdx],
          weight: round1(cues[shortIdx].weight * 0.7),
          note: cues[shortIdx].note + '（上一句语气正常，也可能只是随手一答）',
        };
        contextNotes.push('上一句语气正常，这条短回复的权重下调');
      }
    }

    const result = composeResult({ text: msg.text, cues, softeners: base.softeners, prosody: null });

    messages.push({
      i,
      sender: msg.sender,
      time: msg.time,
      text: msg.text,
      mentions,
      contextNotes,
      level: result.level,
      score: result.score,
      verdictText: result.verdictText,
      summary: result.summary,
      subtexts: result.subtexts,
      cues: result.cues,
      softeners: result.softeners,
      reply: result.reply,
      tip: result.tip,
      source: 'rules',
      refined: false,
    });
  }

  const { speakers, highlights } = summarizeChat(messages);

  return {
    mode: 'chat',
    source: 'rules',
    count: messages.length,
    speakersCount: speakers.length,
    messages,
    speakers,
    highlights,
    overview: null,
    llmError: '',
  };
}
