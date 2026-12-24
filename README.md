# human-hear

听一句话，也听它没说的那部分。**居心“可”测**（human-hear）：判断一段文字或语音是否可能另有意思，并给出依据。

> 只做提示，不做定论。结果仅基于文字与语气信号，脱离上下文可能误读。

## 运行

需要 Node.js 18+（零依赖，无需 npm install）：

```bash
cd human-hear
npm start        # 等价于 node server.mjs
```

浏览器打开 <http://127.0.0.1:5183>。换端口：`PORT=6000 npm start`。

## 输入

一个输入区，两样都行，可以只给其一，也可以一起给：

- **只贴文字**：粘贴一句话（或前后几句），输出提示卡：三档结论、字面意思、最多 3 条可能的潜台词、命中的线索、缓和信号、回复建议。
- **语音**：选一段语音文件（mp3 / wav / m4a / ogg / webm 等浏览器能播的格式，3 分钟以内），或直接「录一段」。
  浏览器只给**安全页面**开放麦克风：在本机用 `http://127.0.0.1:5183` 打开即可。用普通 `http://<主机>:5183`（远程或域名）打开时浏览器会禁用麦克风，页面会提示原因；此时上传录音文件不受影响。服务只监听本机 `127.0.0.1`，未做任何内网穿透或公网暴露。
- **系统音**：点「录系统音」可录电脑正在播放的声音（微信/QQ 通话、会议、视频等），走浏览器 `getDisplayMedia` 抓系统输出。弹窗里选「整个屏幕」并勾选「同时分享系统音频」，点浏览器浮条的「停止共享」或页面按钮结束，之后与麦克风录音共用同一条解码 / ASR / 语气管线。仅桌面版 Chrome / Edge（Chromium）支持；录到的是系统混音，通知音也会进来，外放时建议戴耳机避免麦克风和系统音重复收音。
- **语音 + 自动转写（ASR）**：文字留空且勾选「自动识别语音内容」时，服务端把音频交给本机的 ASR 服务转写成文字，再拿去算语速、跑文字规则，和语气信号一起判断。
- **语音 + 手填文字**：手动在「文字（可选）」里写的内容优先于 ASR（手填了就不调 ASR），适合自动识别有错字时纠正。
- **纯文字**：只贴文字就只做文字分析。

语音的处理方式：

- 浏览器先用 Web Audio 解码成 16k 单声道 PCM，发给本机服务；音频不出本机（除非你配置了 LLM 接口或 ASR 指向外部地址，否则只在本机流转）。
- 服务端用纯 JS 逐帧测量（20ms 一帧）：自相关基频 + 电平，再统计语速、停顿、音高起伏、句尾走向、音量走势、重音片段。
- ASR 走 AI-hear 的本地 ASR 服务：`POST http://127.0.0.1:8790/transcribe`，请求体 `{ audioBase64: WAV, filename: "voice.wav", speech: true }`（`speech: true` 跳过人声分离、用语音提示词并过滤低置信度结果）。地址可用环境变量 `ASR_URL` 覆盖；服务没运行或识别失败时自动降级为「只分析语气」，卡片上会提示原因。实时状态见 `GET /api/asr-status`。
- 结果卡依次显示：语音识别文字（自动转写）→ 语气测量面板（6 项指标 + 音高/音量走势图 + 测量原文）→ 判断线索 → 回复建议。

语气测量的构念口径参考 [asIrPt/AI-hear](https://github.com/asIrPt/AI-hear)（MIT）的 `prosody-core.mjs`：

| 指标 | 口径 |
|---|---|
| 停顿 | 比语音电平（90 分位）低 20 dB 以上、持续 ≥ 0.25 秒的段；首尾空白单独统计 |
| 音高 | 清晰度 ≥ 0.6 的帧；剔除离中位超过一个八度（12 半音）的离群；中位、5%–95% 音域、波动（半音） |
| 轮廓 | 前/后半段中位音高差 > 1 半音判上行/下行，否则平稳 |
| 句尾 | 时间上最后 0.4 秒的音高中位数 − 整体中位数（> +1.2 半音算上扬，< −2.5 半音算下沉） |
| 语速 | 转写字数 ÷ 总时长；转写字数 ÷ 发声时长（总时长 − 停顿 − 首尾空白） |
| 音量 | 发声帧（不低于语音电平 25 dB 且高于 −90 dB）的中位、波动、动态范围；前后半段均值差 > 1.5 dB 判渐强/渐弱 |
| 重音 | 音高比基线高 ≥ 2 半音或响度比中位高 ≥ 4 dB 的连续片段（≥ 0.1 秒） |

语气信号（接入提示卡，与文字线索一起计分）：

- 句尾上扬 → 反问、试探、期待回应
- 句尾下沉 → 疲惫、失落或冷淡（弱信号）
- 音高起伏大 / 音高平坦 → 情绪外放、激动 / 克制、敷衍、累
- 语速偏快（≥ 5.5 字/秒）/ 偏慢（≤ 3 字/秒）→ 着急紧张 / 斟酌犹豫
- 停顿偏多或偏长、开口前停顿 → 犹豫、欲言又止
- 音量渐弱 / 渐强 → 底气不足、退让 / 情绪升级、施压
- 有加重音 → 被加重的片段是对方真正在意的重点

## 两种分析模式

| 模式 | 怎么开启 | 说明 |
|---|---|---|
| 本地规则 | 默认 | 内置 30+ 中文语用规则 + 语气规则，离线可用，不联网 |
| 规则 + LLM 增强 | 右上角「设置」填 OpenAI 兼容接口 | 规则先抽线索（含语气测量文本），再交给模型综合出提示卡；模型调用失败自动退回规则结果 |

设置里可填任意 OpenAI 兼容接口，例如：

- DeepSeek：`https://api.deepseek.com/v1` + `deepseek-chat`
- 通义千问：`https://dashscope.aliyuncs.com/compatible-mode/v1` + `qwen-plus`
- OpenAI：`https://api.openai.com/v1` + `gpt-4o-mini`

API Key 只保存在当前浏览器的 localStorage，经本机服务转发到所填接口，不写到磁盘上的任何文件。

## 结果卡怎么读

- **结论**：三档——很可能另有意思 / 可能另有所指 / 听起来像字面意思
- **字面意思**：这句话直白的含义
- **居心“可”测**：最多 3 条可能的潜台词，带可能性与依据
- **语气测量**（语音模式）：语速、停顿、音高、句尾、音量、重音 + 走势图
- **判断线索**：命中了哪些规则、哪几个词、为什么
- **缓和信号**：波浪号、笑声、表情等（说明对方在放软语气）
- **可以这样回**：一句具体的回复建议

## 目录

```
human-hear/
├─ server.mjs            # 零依赖 HTTP 服务 + 静态托管（默认 127.0.0.1:5183）
├─ lib/
│  ├─ rules.mjs          # 文字规则引擎 + 统一评分/卡片组装 composeResult
│  ├─ prosody.mjs        # 语气分析：逐帧测量、prosody 统计、语气 → 提示信号
│  ├─ asr.mjs            # 本地 ASR 客户端：PCM → WAV → AI-hear ASR 服务转写
│  └─ llm.mjs            # LLM 增强层：prompt、OpenAI 兼容调用、结果合并
├─ public/
│  ├─ index.html
│  ├─ style.css
│  └─ app.js             # 文字/语音切换、语音解码与录音、结果渲染
└─ package.json
```

## 增改规则

文字规则在 `lib/rules.mjs` 的 `RULES` 数组里加一条即可：

```js
{
  id: 'my-rule', group: '婉拒', label: '「回头再说」',
  re: /回头再说/u,
  weight: 2.2,                       // 越大越可疑
  note: '为什么不直接回答——给用户看的依据说明',
  subtext: '可能的潜台词，一句话',
  likelihood: 'medium',
  reply: '可以这样回：……',
}
```

语气阈值和信号在 `lib/prosody.mjs`：顶部常量区（`PAUSE_BELOW_DB`、`MIN_CLARITY`、`TAIL_WINDOW_SEC`、`EMPHASIS_SEMITONES`、`EMPHASIS_DB` 等）与 `prosodyToCues()`。

评分：命中信号权重之和 + 信号种类叠加加成（每多一类 +0.5）。
≥ 4.6 为「很可能」，≥ 2.5 为「可能」，其余为「像字面意思」。
（「好。」「嗯嗯」这类单字短回复和单独的句号只算弱信号，不会因此升到「可能」。）

## API

- `GET /api/health` → `{ ok, name, version }`
- `POST /api/analyze` `{ text, llm?: { baseUrl, apiKey, model } }` → `{ ok, result, llmError }`
- `POST /api/analyze-voice` `{ audio: base64(Int16LE mono 16k), text?, asr?, llm? }` → `{ ok, result, llmError }`
  - `text` 非空：以手填文字为准，不调用 ASR；`text` 为空且 `asr !== false`：自动 ASR 转写
  - `result.asr` 为识别结果（`text / language / segments / backend`），`result.asrWarning` 为失败原因
- `GET /api/asr-status` → `{ ok, asr: { ok, backend, model, device, error } }`
- `POST /api/test-llm` `{ llm }` → `{ ok, model, reply }` 或 `{ ok: false, error }`

## 安全边界

- 服务只监听 `127.0.0.1`，**不要直接暴露到公网**，也不要用反代把它挂到公网。
- 所有请求先过 **Host 白名单**：只认 `127.0.0.1` / `localhost` / `[::1]` 以及 `HOST` 实际绑定的地址；`Host: evil.example` 这类 DNS rebinding 直接 403。确实要经受信反代 / Tailscale 访问时，启动加 `ALLOWED_HOSTS=你的域名`（逗号分隔多个）显式放行。
- 带了 `Origin` 的请求按**完整 origin** 校验：协议（loopback 只接受 http）、主机名、端口都要与 `Host` 一致；别的端口上的本机页面（如 `Origin: http://127.0.0.1:9999`）、跨站页面、`Origin: null` 都是 403；`/api/*` 的 POST 还要求 `Content-Type: application/json`（否则 415）。curl 等不带 Origin 的本地脚本不受影响。
- `llm.baseUrl` 是使用者自己填的，服务端会向它发请求——这等于一个受控的对外请求口，只适合在本机/可信环境自用。
