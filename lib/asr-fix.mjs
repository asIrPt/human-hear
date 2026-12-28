// 无 LLM 时也能生效的 ASR 同音字/断句修正：只收"几乎不会误伤"的写法。
// 更灵活的同音纠错交给 LLM（lib/llm.mjs 的 correctAsrText）。

const FIXES = [
  [/你慢吧/g, '你忙吧'],
  [/(改天|回头|以后|下次|现在|明天|今天|等会|一会|待会|晚点)在说/g, '$1再说'],
  [/在见/g, '再见'],
  // 「好吧 / 行吧 / 算了吧 / 随便吧…」被识别成「好把 / 行把…」：只在前词与句末标点/结尾之间替换
  [/(好|行|算了|算|随便|看|说|试|走|来|去|给|等|问|听|用|这样|那样|那|就这)把(?=[，。！？,.!?…\s]|$)/g, '$1吧'],
];

// ASR（SenseVoice / Whisper）几乎总会在陈述句末尾补一个「。」，这不是对方打出来的。
// 单句语音里把转写结果末尾的句号/英文点去掉，避免它显示出来、也避免模型把它当标点习惯来解读。
export function stripAsrTrailingPeriod(text) {
  return String(text || '').replace(/[\s。．.]+$/u, '');
}

export function applyAsrFixes(text) {
  let t = String(text || '');
  if (!t) return t;
  for (const [re, to] of FIXES) t = t.replace(re, to);
  return t;
}
