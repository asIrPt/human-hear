// human-hear 核心单测：离线、不依赖模型/网络/浏览器（npm test）
// 覆盖：标点习惯规则（手打 vs ASR）、同音字修正与句尾句号剥离、音频前处理、LLM 纠错编排。
import { analyzeText } from '../lib/rules.mjs';
import { applyAsrFixes, stripAsrTrailingPeriod } from '../lib/asr-fix.mjs';
import { prepareForAsr, floatsToPcm16 } from '../lib/audio-prep.mjs';
import { analyzeVoiceSamples, processVoiceWithLLM } from '../lib/pipeline.mjs';
import { setLLMTransport, correctAsrText } from '../lib/llm.mjs';

let passed = 0;
let failed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ok   ' + name);
  } catch (err) {
    failed++;
    failures.push(name + ': ' + (err && err.message));
    console.log('  FAIL ' + name + '\n       ' + (err && err.message));
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ok   ' + name);
  } catch (err) {
    failed++;
    failures.push(name + ': ' + (err && err.message));
    console.log('  FAIL ' + name + '\n       ' + (err && err.message));
  }
}
function eq(actual, expected, msg = '') {
  if (actual !== expected) throw new Error(`${msg} expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
}
function ok(cond, msg = 'assertion failed') {
  if (!cond) throw new Error(msg);
}
const cueIds = (r) => (r.cues || []).map((c) => c.id);

// 合成 5 秒测试音频：1s 静音 + 1.2s 小声正弦(幅值 0.02) + 2s 静音 + 0.8s 正弦(幅值 0.02)
function makePrepFixture() {
  const sr = 16000;
  const a = new Float32Array(sr * 5);
  const add = (t0, t1) => {
    for (let i = Math.round(t0 * sr); i < Math.round(t1 * sr); i++) a[i] = 0.02 * Math.sin((2 * Math.PI * 220 * i) / sr);
  };
  add(1.0, 2.2);
  add(4.2, 5.0);
  return { a, sr };
}

console.log('\n[1] lib/rules.mjs — 标点习惯类规则（手打 vs ASR）');
check('手打「有点离谱了。」命中 period-short，0.5 分', () => {
  const r = analyzeText('有点离谱了。');
  ok(cueIds(r).includes('period-short'), 'cues=' + cueIds(r));
  eq(r.score, 0.5);
});
check('fromAsr「有点离谱了。」不命中 period-short，0 个 cue、0 分', () => {
  const r = analyzeText('有点离谱了。', { fromAsr: true });
  eq(cueIds(r).length, 0, 'cues=' + cueIds(r));
  eq(r.score, 0);
});
check('手打「真的吗？？」命中 qmark-multi；fromAsr 不命中', () => {
  ok(cueIds(analyzeText('真的吗？？')).includes('qmark-multi'));
  ok(!cueIds(analyzeText('真的吗？？', { fromAsr: true })).includes('qmark-multi'));
});
check('省略号 / 连用感叹号同样只在手打时生效', () => {
  ok(cueIds(analyzeText('等等……')).includes('ellipsis'));
  ok(!cueIds(analyzeText('等等……', { fromAsr: true })).includes('ellipsis'));
  ok(cueIds(analyzeText('太棒了!!')).includes('excl-multi'));
  ok(!cueIds(analyzeText('太棒了!!', { fromAsr: true })).includes('excl-multi'));
});
check('fromAsr 只跳过标点风格规则，词句类规则照旧（行吧，随便你。）', () => {
  const typed = analyzeText('行吧，随便你。');
  const asr = analyzeText('行吧，随便你。', { fromAsr: true });
  const typingOnly = new Set(['period-short', 'ellipsis', 'qmark-multi', 'excl-multi']);
  ok(cueIds(asr).length > 0, 'asr 仍应有词句类 cue');
  ok(cueIds(asr).every((id) => !typingOnly.has(id)), 'cues=' + cueIds(asr));
  // 手打时多了 period-short（0.5 分 + 多一个信号组的 0.5 加成），ASR 去掉它后分数变低但仍保留词句类信号
  ok(asr.score > 0 && asr.score < typed.score, 'asr=' + asr.score + ' typed=' + typed.score);
});
check('语音分析 fromAsr=true 时不含 period-short，手填(false)时含', () => {
  const zeros = new Float32Array(16000);
  const asr = analyzeVoiceSamples(zeros, { text: '有点离谱了。', fromAsr: true });
  const typed = analyzeVoiceSamples(zeros, { text: '有点离谱了。', fromAsr: false });
  ok(!cueIds(asr).includes('period-short'), 'cues=' + cueIds(asr));
  ok(cueIds(typed).includes('period-short'), 'cues=' + cueIds(typed));
});

console.log('\n[2] lib/asr-fix.mjs — 同音字修正与句尾句号剥离');
check('同音字修正：你慢吧/改天在说/在见/好把…', () => {
  eq(applyAsrFixes('你慢吧'), '你忙吧');
  eq(applyAsrFixes('改天在说，好把。'), '改天再说，好吧。');
  eq(applyAsrFixes('在见'), '再见');
  eq(applyAsrFixes('随便把'), '随便吧');
});
check('正常用法不误伤：「我把门关好了」不变', () => {
  eq(applyAsrFixes('我把门关好了'), '我把门关好了');
});
check('stripAsrTrailingPeriod：去句尾 。/. 与尾随空格，保留 ？ 与小数点', () => {
  eq(stripAsrTrailingPeriod('有点离谱了。'), '有点离谱了');
  eq(stripAsrTrailingPeriod('有点离谱了.'), '有点离谱了');
  eq(stripAsrTrailingPeriod('好。 '), '好');
  eq(stripAsrTrailingPeriod('在吗？'), '在吗？');
  eq(stripAsrTrailingPeriod('版本3.5'), '版本3.5');
  eq(stripAsrTrailingPeriod('没事，你忙吧。'), '没事，你忙吧');
});

console.log('\n[3] lib/audio-prep.mjs — 送 ASR 前处理（只作用于拷贝）');
check('prepareForAsr：长静音裁剪 + 停顿压缩 + 峰值归一（增益封顶 8 倍），原始采样不变', () => {
  const { a, sr } = makePrepFixture();
  const before = Math.max(...Array.from(a, Math.abs));
  const out = prepareForAsr(a, sr);
  eq(out.silent, false);
  eq(out.gain, 8, 'gain 应封顶 8');
  ok(Math.abs(out.sec - 2.66) < 0.12, 'sec=' + out.sec);
  ok(Math.abs(out.origSec - 5) < 1e-6, 'origSec=' + out.origSec);
  const peak = out.samples.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  ok(Math.abs(peak - 0.16) < 0.01, 'peak=' + peak);
  const after = Math.max(...Array.from(a, Math.abs));
  eq(after, before, '原始采样被修改了');
});
check('整段静音 → silent=true 且原样返回', () => {
  const zeros = new Float32Array(16000);
  const out = prepareForAsr(zeros, 16000);
  eq(out.silent, true);
  eq(out.samples.length, zeros.length);
});
check('floatsToPcm16：满幅/半幅/负值换算', () => {
  const i16 = floatsToPcm16(new Float32Array([0, 1, -1, 0.5]));
  eq(i16[0], 0);
  eq(i16[1], 32767);
  eq(i16[2], -32768);
  ok(Math.abs(i16[3] - 16383) <= 1, '0.5 -> ' + i16[3]);
});

console.log('\n[4] lib/llm.mjs + lib/pipeline.mjs — LLM 纠错与语音编排（mock 传输层）');
const cfg = { baseUrl: 'http://mock.local/v1', apiKey: 'mock', model: 'mock' };
const cardJson = JSON.stringify({
  level: 'medium',
  literal: '字面',
  summary: '模拟 LLM 结论',
  subtexts: [{ meaning: '模拟潜台词', likelihood: 'medium', why: '模拟依据' }],
  reply: '模拟回复',
});
let pending = [];
let seenUser = [];
setLLMTransport(async (_cfg, system, user) => {
  seenUser.push({ system, user });
  const next = pending.shift();
  if (next instanceof Error) throw next;
  return next !== undefined ? next : cardJson;
});

await checkAsync('correctAsrText：正常纠错', async () => {
  pending = ['你忙吧，改天再说'];
  eq(await correctAsrText('你慢吧，改天在说', cfg), '你忙吧，改天再说');
});
await checkAsync('correctAsrText：去掉「修正后：」前缀', async () => {
  pending = ['修正后：没事，你忙吧。'];
  eq(await correctAsrText('没事，你忙吧', cfg), '没事，你忙吧。');
});
await checkAsync('correctAsrText：解释性输出 / 跑偏时放弃，返回原文', async () => {
  pending = ['抱歉，我无法处理这个请求'];
  eq(await correctAsrText('你慢吧', cfg), '你慢吧');
  pending = ['这是一段被改写得非常非常长的输出，明显不是纠正结果而是扩写内容，用来测试放弃逻辑是否生效。'];
  eq(await correctAsrText('你慢吧', cfg), '你慢吧');
});

await checkAsync('processVoiceWithLLM：ASR 文字先纠错 → 用修正后文字重算 → 出卡', async () => {
  const zeros = new Float32Array(16000);
  const r0 = analyzeVoiceSamples(zeros, { text: '你慢吧，改天在说', fromAsr: true });
  r0.asr = { text: '你慢吧，改天在说', backend: 'mock' };
  pending = ['你忙吧，改天再说', cardJson];
  const out = await processVoiceWithLLM(zeros, r0, cfg);
  eq(out.llmError, '');
  eq(out.result.text, '你忙吧，改天再说');
  eq(out.result.asrCorrected, true);
  eq(out.result.asrRawText, '你慢吧，改天在说');
  eq(out.result.asr.text, '你忙吧，改天再说');
  eq(out.result.summary, '模拟 LLM 结论');
});

await checkAsync('processVoiceWithLLM：纠错失败不影响卡片分析', async () => {
  const zeros = new Float32Array(16000);
  const r0 = analyzeVoiceSamples(zeros, { text: '有点离谱了', fromAsr: true });
  r0.asr = { text: '有点离谱了', backend: 'mock' };
  pending = [new Error('correction timeout'), cardJson];
  const out = await processVoiceWithLLM(zeros, r0, cfg);
  eq(out.result.text, '有点离谱了');
  ok(!out.result.asrCorrected, '不应标记已纠错');
  eq(out.result.summary, '模拟 LLM 结论');
  eq(out.llmError, '');
});

await checkAsync('processVoiceWithLLM：纠错结果只多了句尾「。」时被 strip，不算改动', async () => {
  const zeros = new Float32Array(16000);
  const r0 = analyzeVoiceSamples(zeros, { text: '有点离谱了', fromAsr: true });
  r0.asr = { text: '有点离谱了', backend: 'mock' };
  pending = ['有点离谱了。', cardJson];
  const out = await processVoiceWithLLM(zeros, r0, cfg);
  ok(!out.result.asrCorrected, '不应标记已纠错');
  eq(out.result.text, '有点离谱了');
});

await checkAsync('LLM 提示词带“转写标点由识别模型自动添加”的说明；非 ASR 文字不带', async () => {
  const zeros = new Float32Array(16000);
  const r0 = analyzeVoiceSamples(zeros, { text: '有点离谱了', fromAsr: true });
  r0.asr = { text: '有点离谱了', backend: 'mock' };
  seenUser = [];
  pending = ['有点离谱了', cardJson];
  await processVoiceWithLLM(zeros, r0, cfg);
  ok(seenUser.some((x) => x.user.includes('标点符号是识别模型自动添加')), 'ASR 场景 prompt 缺说明');
  seenUser = [];
  pending = [cardJson];
  const r1 = analyzeVoiceSamples(zeros, { text: '手打的一句话。', fromAsr: false });
  await processVoiceWithLLM(zeros, r1, cfg);
  ok(!seenUser.some((x) => x.user.includes('标点符号是识别模型自动添加')), '手打文字不应带 ASR 说明');
});
setLLMTransport(null);

console.log(`\n===== ${passed} passed, ${failed} failed =====`);
if (failed) {
  for (const f of failures) console.log('FAILED: ' + f);
  process.exit(1);
}
