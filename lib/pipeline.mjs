// 共享流水线：Node 服务与浏览器页面共用（纯 ESM，无 Node 专属 API）。
// 前端 app.js 直接 import 本文件，在浏览器里跑规则 / 语气 / 聊天 / LLM 编排；
// server.mjs 的 /api/* 路由只是它的薄封装（为脚本、旧接口和本地 ASR/LLM 代理保留）。

import { analyzeText, composeResult } from './rules.mjs';
import { TARGET_RATE, extractFrames, buildProsody, prosodyToCues } from './prosody.mjs';
import { analyzeWithLLM, correctAsrText, mergeResults, chatOverview } from './llm.mjs';
import { parseChat, analyzeChat, summarizeChat, MAX_CHAT_MESSAGES } from './chat.mjs';
import { stripAsrTrailingPeriod } from './asr-fix.mjs';

/** 单句 / 文字：规则 + 可选 LLM → { result, llmError } */
export async function analyzeTextFull(text, cfg) {
  const rules = analyzeText(text);
  if (!cfg) return { result: rules, llmError: '' };
  try {
    const llm = await analyzeWithLLM(text, rules, cfg);
    return { result: mergeResults(rules, llm), llmError: '' };
  } catch (err) {
    return { result: rules, llmError: err.message || String(err) };
  }
}

/**
 * 语音：从 16k 单声道 Float32 采样直接算语气（不依赖 ASR）；text 为手填或识别出的文字。
 * fromAsr=true：文字来自语音转写，标点风格类规则（如「短句加句号」）不参与判断。
 */
export function analyzeVoiceSamples(samples, { text = '', fromAsr = false } = {}) {
  const analysis = extractFrames(samples, TARGET_RATE);
  const { text: prosodyDesc, prosody } = buildProsody(analysis, { text });
  const toneCues = prosodyToCues(prosody);
  const textResult = text ? analyzeText(text, { fromAsr }) : null;

  const result = composeResult({
    text,
    cues: [...(textResult ? textResult.cues : []), ...toneCues],
    softeners: textResult ? textResult.softeners : [],
    prosody,
  });
  result.prosodyText = prosodyDesc;

  if (!prosody.hasVoice) {
    result.level = 'low';
    result.verdictText = '未检测到清晰语音';
    result.summary = '没有检测到清晰的说话声（可能是环境音、纯音乐，或录音音量太低）。';
    result.subtexts = [];
    result.reply = '';
  }
  return result;
}

/** 语音结果再叠加 LLM（用识别/手填文字 + 语气测量）→ { result, llmError } */
export async function finalizeVoiceResult(result, cfg) {
  if (!cfg) return { result, llmError: '' };
  try {
    const llm = await analyzeWithLLM(result.text, result, cfg);
    return { result: mergeResults(result, llm), llmError: '' };
  } catch (err) {
    return { result, llmError: err.message || String(err) };
  }
}

/**
 * 语音完整 LLM 流程：
 *  1) 文字来自 ASR 时，先让 LLM 做保守的同音字/断句纠错；有改动就用修正后的文字重算规则卡片
 *  2) 再用（修正后的）文字 + 语气测量出提示卡
 * 纠错或卡片任一步失败都不影响另一截：纠错失败继续用原文，卡片失败退回规则卡片。
 * @returns {{ result: object, llmError: string, correctedText: string }}
 */
export async function processVoiceWithLLM(samples, result, cfg) {
  if (!cfg) return { result, llmError: '', correctedText: '' };

  let base = result;
  let correctedText = '';
  const asrDerived = Boolean(result.asr && result.asr.text && result.text);
  if (asrDerived) {
    try {
      const fixed = stripAsrTrailingPeriod(await correctAsrText(result.text, cfg));
      if (fixed && fixed !== result.text) {
        correctedText = fixed;
        base = analyzeVoiceSamples(samples, { text: fixed, fromAsr: true });
        base.prosodyText = result.prosodyText;
        base.asr = { ...result.asr, text: fixed };
        base.asrWarning = result.asrWarning;
        base.asrRawText = result.text;
        base.asrCorrected = true;
      }
    } catch {
      // 纠错是锦上添花：失败就用原文继续
    }
  }

  try {
    const llm = await analyzeWithLLM(base.text, base, cfg);
    return { result: mergeResults(base, llm), llmError: '', correctedText };
  } catch (err) {
    return { result: base, llmError: err.message || String(err), correctedText };
  }
}

/** 聊天记录：解析/条数校验由调用方做；这里做规则 + 可选 LLM（精判 + 概览）→ { result, llmError } */
export async function analyzeChatFull(raw, cfg) {
  const chat = analyzeChat(raw);
  if (!cfg) return { result: chat, llmError: '' };

  const errors = [];

  // 1) 精判：规则分最高的几条，带最近 6 条上文让模型出卡片
  const targets = chat.messages
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 6);
  for (const msg of targets) {
    const context = chat.messages
      .slice(Math.max(0, msg.i - 6), msg.i)
      .map((m) => `${m.sender}${m.time ? `(${m.time})` : ''}: ${m.text}`)
      .join('\n');
    try {
      const llm = await analyzeWithLLM(msg.text, msg, cfg, context);
      const merged = mergeResults(msg, llm);
      Object.assign(msg, {
        level: merged.level,
        verdictText: merged.verdictText,
        summary: merged.summary,
        subtexts: merged.subtexts,
        reply: merged.reply,
        tip: merged.tip,
        llmNote: merged.llmNote || '',
        source: 'rules+llm',
        refined: true,
      });
    } catch (err) {
      errors.push(err.message || String(err));
      break; // 接口级失败就不继续逐条重试
    }
  }

  // 2) 整体概览
  try {
    chat.overview = await chatOverview(chat.messages, cfg);
  } catch (err) {
    errors.push(err.message || String(err));
  }

  // 精判可能改了 level：重新聚合说话人与关键片段
  const summary = summarizeChat(chat.messages);
  chat.speakers = summary.speakers;
  chat.highlights = summary.highlights;
  if (chat.overview && Array.isArray(chat.overview.keyIndices)) {
    for (const m of chat.messages) m.keyMoment = chat.overview.keyIndices.includes(m.i);
  }
  chat.source = chat.messages.some((m) => m.refined) || chat.overview ? 'rules+llm' : 'rules';
  chat.llmError = [...new Set(errors)].slice(0, 2).join('；');
  return { result: chat, llmError: chat.llmError };
}

export { parseChat, MAX_CHAT_MESSAGES, TARGET_RATE };
