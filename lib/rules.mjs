// human-hear 规则引擎：从中文文本里抽取"可能有言外之意"的信号。
// 只做提示，不下定论。所有规则都可在此增删。

const RULES = [
  // ── 敷衍 / 冷淡 ─────────────────────────────────────────────
  {
    id: 'short-reply',
    group: '敷衍',
    label: '单字/短回复',
    re: /^(?:哦+|噢+|喔+|嗯+|恩+|呃+|行|好|好吧|可以|知道了|收到|行吧|哦哦|嗯嗯|呵呵)[。.…~～!！?？\s]*$/u,
    weight: 1.4,
    note: '整条消息只有一两个字的回应，通常表示不想继续这个话题，或兴致不高。',
    subtext: '不太想继续聊，或者兴致不高（也可能只是忙）',
    likelihood: 'medium',
    reply: '如果对方只回了一两个字，可以先把话题放下；真在意的话，用轻松的方式再确认一次，别追问。',
  },
  {
    id: 'single-ha',
    group: '敷衍',
    label: '单个「哈」',
    re: /^哈{1,2}[。.…~～!！?？\s]*$/u,
    weight: 1.8,
    note: '「哈」只有一个或两个，通常是礼貌性的笑、尴尬或敷衍，而不是真的觉得好笑。',
    subtext: '礼貌性地笑一下，其实没觉得多好笑',
    likelihood: 'medium',
    reply: '不用顺着这个笑点展开，换个对方更在意的话题试试。',
  },
  {
    id: 'whatever',
    group: '让步',
    label: '「随便你 / 你开心就好」',
    re: /(?:随便你|随你吧?|你开心就好|你高兴就好|都行吧?|你定吧?|看你吧?|你说了算)/u,
    weight: 2.6,
    note: '表面是让步、把选择权交出去，实际可能是放弃沟通或带着一点不满。',
    subtext: '不想再争了，心里可能有点不满或疲惫',
    likelihood: 'medium',
    reply: '别真的"随便"处理，可以主动给一个具体方案，并问一句"你是不是不太想这样？"',
  },

  // ── 婉拒 / 拖延 ─────────────────────────────────────────────
  {
    id: 'soft-no',
    group: '婉拒',
    label: '「再说吧 / 改天」',
    re: /(?:再说吧?|改天再?[说约聊聚]?|下次吧?|下次一定|回头再?[说聊]?|以后再说|有时间再说|有空再说|有空再聊|改天约|改天请你)/u,
    weight: 2.5,
    note: '"再说吧 / 改天"没有给具体时间，通常是不打算答应，又不想直接拒绝。',
    subtext: '不想直接拒绝，先拖一拖；大概率不会真的"再说"',
    likelihood: 'high',
    reply: '给对方一个台阶："没事，那等你方便了再说"，不要追问具体时间。',
  },
  {
    id: 'hedge-maybe',
    group: '婉拒',
    label: '「看情况 / 我尽量」',
    re: /(?:看情况吧?|看吧|我尽量|尽力吧|试试吧|考虑一下|我考虑考虑|想想吧|也许吧|可能吧|不一定|到时候再看|到时候看|我看看吧|看时间吧)/u,
    weight: 2.0,
    note: '"看情况 / 我尽量 / 也许吧"是在给自己留退路，答应得很勉强。',
    subtext: '并不确定会去做，先把话说活',
    likelihood: 'medium',
    reply: '可以温和地确认："大概什么时候能定？我好安排。"',
  },

  // ── 反讽 / 阴阳 ─────────────────────────────────────────────
  {
    id: 'sarcasm-hehe',
    group: '反讽',
    label: '「呵呵」',
    re: /呵呵/u,
    weight: 3.0,
    note: '在当代聊天里"呵呵"几乎不是笑，而是嘲讽、无语或不认同。',
    subtext: '不是觉得好笑，而是嘲讽、无语或不认同',
    likelihood: 'high',
    reply: '先别顺着字面接。可以放软语气问一句："你好像有点意见？直说没事。"',
  },
  {
    id: 'sarcasm-praise',
    group: '反讽',
    label: '明褒暗贬',
    re: /(?:可真行|真行啊?|您可真(?:行|棒|厉害)?|好棒棒|真棒呢|好厉害哦|就这|服了|佩服|学到了|高手|厉害了|可以啊你|行啊你|你可真(?:行|棒|厉害|能干)?|太棒了呢|真了不起)/u,
    weight: 3.6,
    note: '配上"呢 / 哦 / 可真"这类词的夸奖，多半是反话，真正意思是嫌弃或不满。',
    subtext: '表面在夸，实际是嫌弃、嘲讽或不满',
    likelihood: 'medium',
    reply: '别急着反驳或自证，先确认情绪："听起来你不太满意？我想听听。"',
  },

  // ── 不满 / 埋怨 ─────────────────────────────────────────────
  {
    id: 'complain-always',
    group: '不满',
    label: '「你总是 / 你从来不」',
    re: /(?:你总是|你老是|你每次都|你从来不|你永远|你根本|你就不能|你怎么总是|你怎么老|每次都这样|又来了|又这样|说了多少[遍次]|说了多少次|说了多少回)/u,
    weight: 2.6,
    note: '用"总是 / 从来"是在翻旧账，说明积压的情绪不止这一件事。',
    subtext: '在表达积压的情绪，重点不是这件事，而是"你一直这样"',
    likelihood: 'high',
    reply: '别急着辩解具体事实，先接住情绪："你是不是一直挺介意的？"',
  },
  {
    id: 'guilt-trip',
    group: '不满',
    label: '「都是我的错 / 怪我」',
    re: /(?:都是我的错|怪我|我活该|我不该|对不起还不行|我都道歉了?|我能怎么办|我也没办法|我还不是为了|我还不是为你好|为你好)/u,
    weight: 2.3,
    note: '"都是我的错 / 为我好"这类话，可能是在让你内疚，或以退为进。',
    subtext: '可能在让你内疚、施压，或以退为进',
    likelihood: 'medium',
    reply: '如果对方在自贬，先别接"对错"，回应感受："我知道你不是故意的，我们看看怎么解决。"',
  },

  // ── 委屈 / 退缩 ─────────────────────────────────────────────
  {
    id: 'withdraw',
    group: '委屈',
    label: '「算了 / 当我没说」',
    re: /(?:算了|当我没说|不说了|不讲了|随它去)/u,
    weight: 2.6,
    note: '"算了"常常不是真的算了，而是失望之后选择不再开口。',
    subtext: '有点失望，不打算再说了，但可能希望你能主动问一句',
    likelihood: 'medium',
    reply: '别回"好"。补一句："我在听的，刚才没说到点上，你继续说？"',
  },
  {
    id: 'fine',
    group: '委屈',
    label: '「没事 / 不用了」',
    re: /(?:^|[，。！!\s])(?:没事|没关系|不用了|不用麻烦|不麻烦你|打扰了|我无所谓|是我不配)(?:$|[，。！!…\s])/u,
    weight: 2.0,
    note: '"没事 / 不用了"可能是真的不用，也可能是失望后的撤退；看上下文。',
    subtext: '可能是失望但不想直说，也可能是真的觉得没事',
    likelihood: 'low',
    reply: '可以轻轻确认一次："真的没事？有事说一声。"给对方一个开口的机会。',
  },
  {
    id: 'youbusy',
    group: '委屈',
    label: '「你忙吧 / 不打扰了」',
    re: /(?:你忙吧|不打扰你?了?|你先忙吧?|那我先不打扰)/u,
    weight: 2.4,
    note: '"你忙吧"有时是体谅，有时是带着失落的退场。',
    subtext: '带着一点失落或赌气，未必是真的体谅',
    likelihood: 'medium',
    reply: '别只回"好"，可以加一句："忙完找你"或者"现在也可以说，怎么了？"',
  },

  // ── 试探 ───────────────────────────────────────────────────
  {
    id: 'probe',
    group: '试探',
    label: '试探性开场',
    re: /(?:在吗|在不在|睡了吗|忙吗|方便吗|有空吗|有时间吗|打扰一下|想问一下|想问你个?事|不知道你有没有|不知道你方不方便|你方便的时候|你觉得呢|你说呢|是不是|会不会|要不要)/u,
    weight: 2.6,
    note: '"在吗 / 方便吗 / 你觉得呢"往往是在试探你的时间和反应，后面才是正题。',
    subtext: '在试探你的时间和反应，可能有事想说但还没想好怎么开口',
    likelihood: 'medium',
    reply: '直接给个方便："在的，你说。"别只回"怎么了"。',
  },
  {
    id: 'ormaybe',
    group: '试探',
    label: '「要不… / 要不要…」',
    re: /(?:要不|要不要|如果可以的话|如果你方便|不然我们?|不如)/u,
    weight: 1.5,
    note: '"要不 / 要不要"是在小心翼翼地提建议或邀请，怕被拒绝。',
    subtext: '在小心翼翼地提出邀请或请求，给你留了拒绝的余地',
    likelihood: 'low',
    reply: '有意向就直接定下来；不行的话给个明确的理由，别含糊。',
  },

  // ── 施压 / 催促 ─────────────────────────────────────────────
  {
    id: 'pressure-time',
    group: '施压',
    label: '催促 / 施压',
    re: /(?:都几点了|怎么还不|赶紧|马上|立刻|现在就|就等你了|别磨蹭|快点|抓紧)/u,
    weight: 2.0,
    note: '时间催促、命令式用词，语气偏强硬，带着不耐烦。',
    subtext: '在催促或施压，带着不耐烦',
    likelihood: 'medium',
    reply: '先回应预期："我大概还需要 X 分钟"，再说原因，通常能灭火。',
  },
  {
    id: 'pressure-crowd',
    group: '施压',
    label: '「大家都 / 别人都」',
    re: /(?:大家都|别人都|谁都能|你看看人家|别人家的|别人都能)/u,
    weight: 2.2,
    note: '搬出"大家 / 别人"来比较，是用群体压力逼你就范。',
    subtext: '用比较和群体压力推你，让你觉得自己不够好',
    likelihood: 'medium',
    reply: '把话题拉回具体事情："别人怎么样先不管，我们看眼前这个怎么解决。"',
  },
  {
    id: 'pressure-question',
    group: '施压',
    label: '质问 / 反问',
    re: /(?:难道|凭什么|你怎么不|你不知道吗|你自己想想|还用问|不是吗[？?]?|你自己不知道|非得让我)/u,
    weight: 2.2,
    note: '反问句往往已经有预设答案，不是真在提问，而是在表达不满或逼你表态。',
    subtext: '问题本身已有答案，更像在表达不满或逼你表态',
    likelihood: 'medium',
    reply: '先表态再解释："我知道你着急/在意，我的问题是……"',
  },

  // ── 客套 / 距离 ─────────────────────────────────────────────
  {
    id: 'formal-nin',
    group: '客套',
    label: '敬语「您」',
    re: /您/u,
    weight: 1.0,
    note: '用「您」通常表示礼貌或刻意保持距离；关系近的人突然改口「您」，可能是在疏远或生气。',
    subtext: '礼貌但保持距离；如果关系本来很近，可能是疏远或不满',
    likelihood: 'low',
    reply: '不必慌张，保持礼貌即可；如果语气突然变"您"，可以私下柔和地问一句。',
  },
  {
    id: 'polite-olive',
    group: '客套',
    label: '社交辞令',
    re: /(?:改天请你吃饭|有空聚聚|有空聚|有机会一起|久仰|客气了|应该的|哪里哪里|不敢当|不敢不敢|言重了)/u,
    weight: 1.5,
    note: '"改天请你 / 有空聚聚 / 哪里哪里"多属客套，不必当真，也别冷落这份善意。',
    subtext: '礼貌性客套，表达善意但未必是具体邀请',
    likelihood: 'low',
    reply: '礼貌接住就好："好呀，有机会约。"',
  },

  // ── 欲言又止 ───────────────────────────────────────────────
  {
    id: 'leading-in',
    group: '欲言又止',
    label: '铺垫 / 试探开头',
    re: /(?:其实|说实话|不是我说|有个?件事|怎么说呢|不知道当讲不当讲|不知道该不该|有句话不知)/u,
    weight: 1.8,
    note: '"其实 / 说实话 / 有件事"是铺垫词，后面通常跟着不太好开口的话。',
    subtext: '话还没说透，后面可能有不太好开口的内容',
    likelihood: 'medium',
    reply: '别急着打断，给一句"你说，我听着"让对方放心讲。',
  },
  {
    id: 'sigh',
    group: '欲言又止',
    label: '叹气「唉」',
    re: /(?:唉|哎)/u,
    weight: 1.4,
    note: '叹气通常是在表达疲惫、无奈，或想引起注意。',
    subtext: '有点无奈或疲惫，可能希望你主动关心',
    likelihood: 'low',
    reply: '问一句"怎么了？听起来有点累"通常比沉默好。',
  },

  // ── 语气标点 ───────────────────────────────────────────────
  {
    id: 'period-short',
    typingOnly: true, // 标点风格类规则：语音转写（ASR）出来的标点是模型自动补的，不算
    group: '语气克制',
    label: '短句加句号',
    re: /^[^。！？!?\n]{1,6}。$/u,
    weight: 0.5,
    note: '很短的一句话却用句号收尾，显得克制、认真或冷淡。',
    subtext: '语气克制或有点冷，不像平时那么放松',
    likelihood: 'low',
    reply: '回想一下平时的聊天习惯：如果对方平时不打句号，这次打句号就值得多关心一句。',
  },
  {
    id: 'ellipsis',
    typingOnly: true,
    group: '欲言又止',
    label: '省略号收尾',
    re: /(?:…|\.{3,})[。]?\s*$/u,
    weight: 1.6,
    note: '句尾的省略号常表示无奈、犹豫、无语，或者话没说完。',
    subtext: '欲言又止、无奈或无语，话里有没说完的部分',
    likelihood: 'medium',
    reply: '可以接一句："你好像还没说完？我听着。"',
  },
  {
    id: 'qmark-multi',
    typingOnly: true,
    group: '情绪强',
    label: '连用问号',
    re: /[？?]{2,}/u,
    weight: 1.4,
    note: '连用问号表示急切、惊讶或逼问。',
    subtext: '情绪比较急，或者在追问、逼问',
    likelihood: 'medium',
    reply: '先快速回应一下对方最急的那个问题，再补充细节。',
  },
  {
    id: 'excl-multi',
    typingOnly: true,
    group: '情绪强',
    label: '连用感叹号',
    re: /[！!]{2,}/u,
    weight: 1.4,
    note: '连用感叹号表示情绪强烈，可能是激动，也可能是不耐烦。',
    subtext: '情绪强烈，可能激动也可能不耐烦',
    likelihood: 'low',
    reply: '语气先放稳，别跟着升级情绪。',
  },
];

// 缓和信号：一般说明对方在释放善意，不计入"可疑分"
const SOFTENERS = [
  {
    id: 'tilde',
    label: '波浪号',
    re: /[~～]/u,
    note: '波浪号通常用来缓和语气、显得亲近。',
  },
  {
    id: 'laugh',
    label: '连串「哈哈」',
    re: /哈{3,}|嘿嘿|嘻嘻/u,
    note: '连串笑声通常是真的觉得好笑，语气友好。',
  },
  {
    id: 'emoji',
    label: '表情 / emoji',
    re: /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]|\[[^\]\s]{1,4}\]|(?:😂|😄|😊|🙂|🤗|❤|🥰|😭|😅|👍)/u,
    note: '配有表情通常能软化语气，说明对方不想让话显得太硬。',
  },
  {
    id: 'friend-call',
    label: '亲昵称呼',
    re: /(?:宝|亲爱的|宝贝|兄弟|姐妹|姐妹儿|哥|姐|老弟|老妹|老师儿?|收到啦|好嘞)/u,
    note: '亲昵称呼是在拉近距离。',
  },
];

const LEVELS = [
  { min: 4.6, key: 'high', text: '很可能另有意思' },
  { min: 2.5, key: 'medium', text: '可能另有所指' },
  { min: 0, key: 'low', text: '听起来像字面意思' },
];

function uniq(arr) {
  return [...new Set(arr)];
}

function collectMatches(text, source) {
  const out = [];
  for (const rule of source) {
    const all = [...text.matchAll(new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : rule.re.flags + 'g'))];
    if (!all.length) continue;
    out.push({ rule, matched: uniq(all.map((m) => (m[0] || '').trim()).filter(Boolean)).slice(0, 4) });
  }
  return out;
}

/**
 * @param {string} raw 原句
 * @param {{ fromAsr?: boolean }} [opts] fromAsr=true 表示文字来自语音转写：
 *   标点（句号/省略号/连用问号感叹号）是识别模型自动补的，不代表对方的打字或标点习惯，
 *   所以 typingOnly 的"标点风格"规则（如「短句加句号」）不参与判断。
 */
export function analyzeText(raw, { fromAsr = false } = {}) {
  const text = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  const activeRules = fromAsr ? RULES.filter((r) => !r.typingOnly) : RULES;
  const cues = collectMatches(text, activeRules).map(({ rule, matched }) => ({
    id: rule.id,
    group: rule.group,
    label: rule.label,
    matched,
    note: rule.note,
    subtext: rule.subtext,
    likelihood: rule.likelihood,
    weight: rule.weight,
    reply: rule.reply || '',
  }));

  const softeners = collectMatches(text, SOFTENERS).map(({ rule, matched }) => ({
    id: rule.id,
    label: rule.label,
    matched,
    note: rule.note,
  }));

  return composeResult({ text, cues, softeners, prosody: null });
}

/**
 * 统一的评分与卡片组装：文字信号 + 语气信号 → 最终结果。
 * @param {{ text?: string, cues?: object[], softeners?: object[], prosody?: object|null }} input
 */
export function composeResult({ text = '', cues = [], softeners = [], prosody = null }) {
  const chars = [...text].length;

  // 评分：命中权重之和 + 信号种类叠加加成
  const groups = uniq(cues.map((s) => s.group));
  let score = cues.reduce((sum, s) => sum + s.weight, 0);
  if (groups.length > 1) score += (groups.length - 1) * 0.5;
  score = Math.round(score * 10) / 10;

  const level = LEVELS.find((l) => score >= l.min);

  // 潜台词候选：按权重从高到低，去重，最多 3 条
  const sorted = [...cues].sort((a, b) => b.weight - a.weight);
  const subtexts = [];
  const seen = new Set();
  for (const s of sorted) {
    if (!s.subtext || seen.has(s.subtext)) continue;
    seen.add(s.subtext);
    subtexts.push({
      meaning: s.subtext,
      likelihood: s.weight >= 2.4 ? 'high' : s.weight >= 1.6 ? 'medium' : 'low',
      why: `${s.label}：${s.matched.map((m) => `「${m}」`).join('')}`,
      group: s.group,
      weight: s.weight,
    });
    if (subtexts.length >= 3) break;
  }
  if (level.key === 'low') {
    // 低分时只保留最弱的一档，避免把弱信号说成潜台词
    for (const s of subtexts) s.likelihood = 'low';
  }

  const top = sorted[0];
  const reply = top ? top.reply || '' : '';
  const summary = buildSummary({ level, groups, cues, softeners, chars, prosody, hasText: Boolean(text) });

  return {
    source: 'rules',
    mode: prosody ? 'voice' : 'text',
    text,
    chars,
    score,
    level: level.key,
    verdictText: level.text,
    summary,
    literal: text || (prosody ? '（未提供转写文字）' : ''),
    subtexts,
    cues,
    softeners,
    reply,
    tip: prosody
      ? '提示仅基于文字与语气信号，脱离上下文可能误读；语气测量受录音质量影响。'
      : '提示仅基于文本信号，脱离上下文可能误读；贴上前一两句会更准。',
    prosody: prosody || null,
  };
}

function buildSummary({ level, groups, cues, softeners, chars, prosody, hasText }) {
  const lead = prosody ? (hasText ? '结合文字与语气，' : '从语气里') : '';
  const target = prosody ? '这段话' : '这句话';
  if (!cues.length) {
    let base;
    if (prosody && !hasText) {
      base = '语气里没有发现明显的言外之意信号。';
    } else if (chars <= 4) {
      base = '内容很简短，没有发现明显的言外之意信号；不过短回复本身也可能只是忙。';
    } else {
      base = '没有发现明显的言外之意信号，听起来就是字面意思。';
    }
    return softeners.length ? `${base} 还带有一些缓和语气的信号，整体偏友好。` : base;
  }
  const toneOnly = Boolean(prosody) && groups.length === 1 && groups[0] === '语气';
  const g = toneOnly
    ? [...cues]
        .sort((a, b) => b.weight - a.weight)
        .slice(0, 3)
        .map((c) => c.label)
        .join('、')
    : groups.join('、');
  if (level.key === 'high') {
    if (toneOnly) return `从语气里听出了「${g}」等信号，这段话大概率不只是字面意思。`;
    return `${lead}命中了 ${groups.length} 类信号（${g}），${target}大概率不只是字面意思。`;
  }
  if (level.key === 'medium') {
    if (toneOnly) return `从语气里听出了「${g}」等信号，可能另有意味，但单凭这段还不足以断定。`;
    return `${lead}检测到${g}等信号，可能另有意味，但单凭${prosody ? '这段' : '这一句'}还不足以断定。`;
  }
  return `${lead}只看到少量弱信号（${g}），整体更像字面表达。`;
}
