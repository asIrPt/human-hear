# human-hear

听一句话，也听它没说的那部分。**居心“可”测**（human-hear）：判断一段文字或语音是否可能另有意思，并给出依据。

> 只做提示，不做定论。结果仅基于文字与语气信号，脱离上下文可能误读。

## 运行

需要 Node.js 18+。`node_modules` 只用于浏览器端离线 ASR（`@huggingface/transformers` + onnxruntime-web 的 wasm 文件）；不装它页面也能跑，只是浏览器内 ASR 不可用。

```bash
cd human-hear
npm install      # 只为浏览器内 Whisper 提供 /vendor 静态文件；跳过也能跑规则/语气/聊天
npm start        # 等价于 node server.mjs
```

浏览器打开 <http://127.0.0.1:5183>。换端口：`PORT=6000 npm start`。

## 架构：分析在浏览器里跑，服务只是可选的“壳”（0.5.0 起）

- 文字规则、语气测量、聊天记录分析、LLM 编排都在 `lib/` 下的纯 ESM 模块里（`rules / prosody / chat / llm / pipeline`），**页面直接 import 这些模块在浏览器执行**（`public/app.js` 是 ES module，`server.mjs` 暴露 `/lib/*.mjs`）。服务端 `/api/analyze*` 只是同一套 `pipeline.mjs` 的薄封装，留给脚本和旧接口。
- **ASR 两种引擎，自动选择**：
  1. 页面挂在 Node 服务下且本机 AI-hear 的 8790 在跑 → 走 `POST /api/asr`（faster-whisper large-v3-turbo，快且准）。
  2. 其余情况（纯静态托管、手机 WebView、或 8790 没起）→ **浏览器内 WASM Whisper**（transformers.js + onnxruntime-web，模型 `onnx-community/whisper-base` 的 q8 量化版，首次下载约 76MB（encoder 23MB + decoder_merged 53MB），之后走缓存；单线程 WASM，实测 1.6 秒中文语音约 5 秒出结果）。`public/asr-worker.mjs` 跑在模块 Worker 里，不卡页面；输出会过滤 Whisper 在静音/噪声上的固定套话和复读。
  - 模型文件经 `GET /api/hf/<repo>/<path>` 同源代理（Node 去 `hf-mirror.com` 取并缓存到 `data/models/`，只放行 `onnx-community|Xenova` 的 `whisper-tiny|base|small` 仓库）。原因：浏览器直连 hf-mirror 拉权重时，文件会 302 到 `cas-bridge.xethub.hf.co`，那一步不带 CORS 头会 `Failed to fetch`。纯静态部署没有这个代理时，worker 会自动退回直连 hf-mirror（能否成功取决于网络环境）。
- **网页版语音识别走本地模型（0.7.1 起）**：`runBrowserAsr()` 先 `HEAD /models/onnx-community/whisper-base/config.json` 探测；站点自带 `dist/models` 时直接同源加载（完全离线，不再依赖 hf-mirror），没带才退回 `/api/hf` 代理或 hf-mirror 下载。`refreshAsrStatus()` 的状态文案也据此区分“已随站点打包”与“首次下载”。实测：纯静态服务器下 `Capacitor` 不存在 → 录一段 → 本机 whisper WASM 识别成功、0 控制台报错；`server.mjs` 模式（8790 未开）同样可用。
- **ASR 标点不参与判断（0.8.4 起）**：SenseVoice / Whisper 几乎总会在陈述句末尾自动补一个「。」，这不是对方打出来的，之前会误触发「短句加句号 → 语气克制」。
  - `lib/asr-fix.mjs → stripAsrTrailingPeriod()`：单句语音里把 ASR 文本末尾的 `。．.`（含尾随空格）去掉，保留 `？/！` 与数字小数点（`版本3.5` 不变）；结果页的「语音识别」文本与分析用文本一致。
  - `analyzeText(raw, { fromAsr:true })` / `analyzeVoiceSamples(samples, { text, fromAsr:true })`：`typingOnly` 规则（`period-short` 短句加句号、`ellipsis` 省略号收尾、`qmark-multi` 连用问号、`excl-multi` 连用感叹号）**在文字来自 ASR 时跳过**；手填文字与聊天记录照旧生效。
  - 所有 ASR 来源都带 `fromAsr`：页面单句语音、App 单句（含 LLM 纠错后的重算 `processVoiceWithLLM`）、服务端 `/api/analyze-voice`、多人对话逐人分析（页面 `buildMultiResult` 与 `server.mjs handleDiarize`）。
  - LLM 提示词在【原句】后追加说明：“原句由语音自动转写得到，标点是识别模型自动添加的，不代表对方的打字或标点习惯”。
  - 单测（[`tests/run-tests.mjs`](./tests/run-tests.mjs)，`npm test`）：手打「有点离谱了。」命中 `period-short`（0.5 分）；`fromAsr` 同文 0 个 cue、0 分；手打「真的吗？？」命中 `qmark-multi`，`fromAsr` 不命中；LLM 纠错若回带「。」也会被 strip 掉，不会误判成“已纠错”。
- **ASR 前处理与纠错（0.6.2 起）**：
  - 送识别前先过 `lib/audio-prep.mjs` 的 `prepareForAsr()`：20ms 帧能量找语音段 → 裁掉首尾静音（各留 150ms）→ 把 >0.7 秒的停顿压到约 0.5 秒 → 峰值归一到 0.7（上限 +18dB）；整段静音直接不送识别。**只改送 ASR 的拷贝**，语气分析仍用原始采样（绝对音量/停顿特征不变）。
  - 规则层同音修正 `lib/asr-fix.mjs`：`你慢吧→你忙吧`、`改天在说→改天再说`、`好把→好吧` 等保守替换，纯离线可用。
  - 配了 LLM 且文字来自 ASR 时：`pipeline.processVoiceWithLLM()` 先调 `llm.correctAsrText()` 让模型**只纠同音字/断句**（temperature 0，输出过长/像解释就放弃），有改动则用修正后的文字重算规则卡片与语气合并，结果里带 `asrCorrected / asrRawText`，页面标「已纠错」并显示纠错前文本；纠错失败不影响后续卡片分析。
- **LLM**：页面能访问 `/api/health` 时自动把模型调用改走本机 `POST /api/llm-chat` 代理（绕开浏览器 CORS）；纯静态/无服务时直连模型接口（对方必须允许跨域，否则卡片会提示原因并退回规则结果）。
- 于是：**没有 Node 也能用**——把 `public/` 和 `lib/` 一起静态托管（或以后塞进手机 WebView），规则、语气、聊天记录、浏览器 ASR 全都照常；只有想用本机 8790 ASR 或绕过 CORS 时才需要 `node server.mjs`。

## Android App（0.6.0 起，Capacitor 9）

`android/` 是 Capacitor 原生工程，APK 完全独立运行、**不需要电脑或 Node 服务**：

- **分析全在 WebView 里跑**：规则、语气、聊天记录与网页版同一套 `lib/*.mjs`（`scripts/build-web.mjs` 把 `public + lib + vendor(transformers/ort) + models` 组装进 `dist/`，`cap sync` 再拷到 `android/app/src/main/assets/public`）。
- **ASR 离线内置：sherpa-onnx + SenseVoice-small（0.7.0 起）**
  - App 里不再用浏览器内的 Whisper WASM，换成原生插件 `SenseVoicePlugin.java`（`window.Capacitor.Plugins.SenseVoice`）：调 `sherpa-onnx-2.0.4.aar` 的 `OfflineRecognizer` + `OfflineSenseVoiceModelConfig`（`language=zh`、`useInverseTextNormalization=true`、`greedy_search`、CPU 2 线程），模型是 `model.int8.onnx`（228MB）+ `tokens.txt`，以 assets 路径 `public/models/sense-voice/…` 读取。
  - 模型在 APK 里**不压缩存储**（`androidResources.noCompress += ['onnx']`），sherpa-onnx 直接从 APK assets 读；首次识别时懒加载（加载耗时会计入返回的 `elapsedMs`），识别在单线程后台线程池里跑。
  - `transcribe({ audio: base64(Int16LE mono 16k) }) → { text, lang, emotion, event, elapsedMs }`；`status() → { available, state: idle|loading|ready|error, error }`。页面处理顺序不变：VAD 前处理 → SenseVoice → 规则同音修正 → 可选 LLM 纠错/卡片；提示卡会显示 `sherpa-onnx · SenseVoice` 来源以及情绪/事件标签。
  - 为压体积：原生库只保留 `arm64-v8a`（`abiFilters`），APK 不再带 Whisper 模型与 transformers/ort 的 wasm（`scripts/build-web.mjs --app` 只装 `public + lib + models/sense-voice`）；当前版本（0.8.4）APK 约 **297MB**（0.7.0 刚切 SenseVoice 时约 268MB，0.8.0 加入说话人分离模型后约 301MB，0.8.2 把分段模型换成 int8 后回落到 297MB）。
  - 本机实测（Node 版 sherpa-onnx 2.0.4 + 同一份 int8 模型）：官方 5.59s 中文测试音频 710ms、PowerShell TTS「没事，你忙吧。」329ms，转写文本正确。
  - Web / 纯静态 / 桌面端不变：仍用 8790 large-v3-turbo 或浏览器内 Whisper WASM。
- **LLM**：App 内用 `CapacitorHttp.post` 原生请求（绕开 WebView CORS），设置里照常填 baseUrl / apiKey / model。
- **原生系统音录制** `android/app/src/main/java/com/asirpt/humanhear/SystemAudioPlugin.java` + `SystemAudioService.java`：
  - `window.Capacitor.Plugins.SystemAudio`：`isSupported()` / `start()` / `stop()`；`start()` 先申请 `RECORD_AUDIO`，再弹系统 `MediaProjection` 授权 → 前台服务（`foregroundServiceType="mediaProjection"` + 通知）→ `AudioPlaybackCaptureConfiguration`（USAGE_MEDIA / USAGE_GAME / USAGE_UNKNOWN）+ `AudioRecord` 16k 单声道 PCM16，缓存到内存（上限 3 分钟）。
  - `stop()` 返回 `{ pcmBase64, sampleRate:16000, durationSec, endedEarly }`，页面转成 `Float32Array` 并生成 WAV 预览，之后与普通语音走同一条语气 + ASR + 提示卡管线。
  - **能录到**：正在播放的媒体声音（视频/音乐/允许被捕获的语音消息等）；**录不到**：`USAGE_VOICE_COMMUNICATION` 的通话（微信/QQ 语音通话等）、声明禁止捕获的 App、DRM 内容。每次录制都要用户点一次系统授权；Android 10（API 29）以下不可用。
  - 系统提前结束（用户在通知栏/浮条点停止）时，`stop()` 仍会返回已缓存的数据（`endedEarly:true`）。
  - 录到的 PCM 峰值低于 -56dBFS 时判定为**全程静音**并给出提示（通常是正在播放的 App 禁止被捕获 / 系统限制内录），不再把一段静音当语音去分析。
- **0.6.1 修复**：`AndroidManifest.xml` 补上 `MODIFY_AUDIO_SETTINGS`。Capacitor 的 `BridgeWebChromeClient` 在 WebView 用麦克风时会同时请求 `RECORD_AUDIO` 与 `MODIFY_AUDIO_SETTINGS`，且要求**全部**授予才放行；不声明后者会被 Android 直接判定为拒绝，导致「授权了录音权限，App 里点『录一段』仍报麦克风被拒绝」。`SystemAudioService` 的前台服务启动也移进 try/catch，异常直接回传给页面而不是静默超时。
- **构建**（本机已验证）：需要 JDK 17+（本机 JDK 25 可用）、Android SDK（`platform-tools`、`platforms;android-37.0`、`build-tools;37.0.0`，`android/local.properties` 写 `sdk.dir`）。
  ```powershell
  node scripts/fetch-native-assets.mjs   # 首次：下载 sherpa-onnx-2.0.4.aar → android/app/libs/，SenseVoice 模型 → data/models/sherpa/sense-voice/
  npm run build:app:web                  # = node scripts/build-web.mjs --app，组装 App 用 dist（SenseVoice only）
  npx cap sync android
  $env:JAVA_HOME='<你的 JDK 目录>'; $env:ANDROID_HOME='<你的 Android SDK 目录>'   # 按本机实际路径替换
  cd android; .\gradlew.bat assembleDebug
  # 产物：android/app/build/outputs/apk/debug/app-debug.apk（debug 签名，约 297MB，仅 arm64-v8a）
  ```
  不想重新打 App 时网页版仍用 `npm run build:web`（Whisper + vendor）做静态包/无头测试。
  若 Maven Central 拉依赖不稳，可在 `GRADLE_USER_HOME/init.d/` 放一个把 `repo.maven.apache.org`/`dl.google.com` 重写到 `maven.aliyun.com` 的 init 脚本（本机构建时用过）。
- **未覆盖**：iOS 工程、APK 上真机的系统音捕获与 SenseVoice 原生解码实测（本机无 USB 设备；已用 Node 版 sherpa-onnx 2.0.4 + 同一份模型验证识别效果，并用注入的 Capacitor mock 在无头 Chrome 里走通 SenseVoice→规则→LLM 全链路与编译打包）。

## 输入

一个输入区，两样都行，可以只给其一，也可以一起给：

- **只贴文字**：粘贴一句话（或前后几句），输出提示卡：三档结论、字面意思、最多 3 条可能的潜台词、命中的线索、缓和信号、回复建议。
- **语音**：选一段语音文件（mp3 / wav / m4a / ogg / webm 等浏览器能播的格式，3 分钟以内），或直接「录一段」。
  浏览器只给**安全页面**开放麦克风：在本机用 `http://127.0.0.1:5183` 打开即可。用普通 `http://<主机>:5183`（远程或域名）打开时浏览器会禁用麦克风，页面会提示原因；此时上传录音文件不受影响。服务只监听本机 `127.0.0.1`，未做任何内网穿透或公网暴露。
- **系统音**：点「录系统音」可录电脑正在播放的声音（微信/QQ 通话、会议、视频等），走浏览器 `getDisplayMedia` 抓系统输出。弹窗里选「整个屏幕」并勾选「同时分享系统音频」，点浏览器浮条的「停止共享」或页面按钮结束，之后与麦克风录音共用同一条解码 / ASR / 语气管线。仅桌面版 Chrome / Edge（Chromium）支持；录到的是系统混音，通知音也会进来，外放时建议戴耳机避免麦克风和系统音重复收音。
- **语音 + 自动转写（ASR）**：文字留空且勾选「自动识别语音内容」时，服务端把音频交给本机的 ASR 服务转写成文字，再拿去算语速、跑文字规则，和语气信号一起判断。
- **语音 + 手填文字**：手动在「文字（可选）」里写的内容优先于 ASR（手填了就不调 ASR），适合自动识别有错字时纠正。
- **纯文字**：只贴文字就只做文字分析。
- **聊天记录（≤200 条）**：输入区切到「聊天记录 · 200 条内」，粘贴群聊/对话记录：
  - 支持格式：`昵称 2024-05-01 21:03:12`（下一行写内容，可多行）、`2024-05-01 21:03:12 昵称(123456)`、`[21:03] 昵称：内容`、`昵称：内容`；解析成每条带说话人的消息，超过 200 条会提示截取。
  - **本地规则逐条**：每条消息跑一遍规则，并对短回复做上下文修正——上一句带情绪（不满/施压/反讽/委屈）时「哦/嗯/好」这类短回复分量上调（新增「紧张语境下的短回复」信号），上一句语气正常时短回复权重下调。
  - **结果**：说话人卡片（发言数、各档数量、常命中的信号）、最值得留意的几条（Top 8，带上一句上下文与依据）、全部消息时间线（按档着色，点开任意一条看完整提示卡）。
  - **LLM 增强（设置里配了接口时自动开启）**：对规则分最高的 6 条带最近 6 条上文精判（`/api/analyze` 同一套 prompt +【上文】），再对整段对话出「整体概览」（气氛、各人状态、最值得留意的消息序号、建议）；文本超长时按 12000 字预算分块再合并。任何一步失败都退回本地规则结果并提示原因。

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

## 多人对话录音（说话人分离 · 0.8.0）

单句语音模式假设整段录音是一个人；要分析「一段录音里有两个人及以上」的对话，勾选语音面板里的 **「多人对话录音：自动区分说话人」**（`#multiToggle`）：

```
录音/上传 → 说话人分离（diarization）→ 逐段转写（带起止时间）
          → 每位说话人：只拼他自己的片段，单独测语气 + 规则提示卡（有 LLM 再逐人精修）
          → 整体互动（LLM）：关系氛围 / 谁主导谁回避 / 怎么接话（和聊天模式共用 chatOverview 提示词）
```

- **能力来源**：
  - 服务端（`http://127.0.0.1:5183`）：`lib/sherpa-node.mjs` 用 npm `sherpa-onnx@2.0.4`（WASM 内核，单线程）加载 SenseVoice + pyannote segmentation-3 + 3D-Speaker campplus(zh-cn) 声纹；`POST /api/diarize` 返回逐段转写 + 每位说话人的规则/LLM 卡片 + 互动概览。
  - App（0.8.0+）：`SenseVoicePlugin.diarize({ audio, numSpeakers })` 调 AAR 里的 `OfflineSpeakerDiarization` 做分离+逐段 SenseVoice 转写（assets 里多打包 `diarization/pyannote-segmentation-3-0-int8.onnx` 1.47MB（0.8.0 初版用 fp32 `model.onnx` 5.7MB）+ `3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx` 27MB，APK 约 297MB）；逐人语气/规则/LLM 卡片与互动概览由页面 `buildMultiResult()` 在本地算（与单句模式同一套内核算），原生只返回原始片段。
  - 纯静态网页：不支持（选项自动禁用并提示用 Node 服务或 App）。
- **参数**：`numSpeakers` 不传/0 = 自动判断人数（`-1`）；可传 1–8 指定人数；聚类阈值 0.5；`minDurationOn 0.3s / minDurationOff 0.5s`；相邻同说话人且间隔 <0.35s 的片段合并；空文本 / <0.1s 片段丢弃；说话人按首次出现顺序编号（说话人1、说话人2…，**不代表真实身份**）。
- **本机实测**（Node 版 sherpa-onnx + 同一份模型）：
  - `1-two-speakers-en.wav`（16s）：分离出 2 人 4 段，分离+转写约 3.2s；
  - `0-four-speakers-zh.wav`（56.86s）：分离出 4 人 10 段，中文转写全部正确（“这是一个测试说话人日志的音频…”等），约 14–17s（WASM 单线程数据；0.8.2 起服务端改原生多线程后约 3.3s，见“性能优化”）；
  - 无头 Chrome 走 server 模式：上传 16s wav → 页面显示「多人对话录音分析 · 2 位说话人 · 4 段语音」+ 两位说话人卡片 + 时间轴；配 mock LLM 后出现「整体互动」概览与逐人「LLM 精判」；App 原生 mock（`diarize`）同一套页面逻辑通过，控制台 0 报错。
- **限制**：仅凭声音只能区分“说话人几”，不知道真实身份；抢话/重叠说话/背景电视声/方言/极短语气词归属会不稳；3 人以上精度下降；单段上限 3 分钟，每位说话人最多取 120 秒音频测语气；WASM 版服务端比原生慢（约 1/4–1/3 实时）。

### 移动端排版（0.8.1）

- `@media (max-width: 640px)`：隐藏长提示 `.voice-tip`；上传区/图标/标题压缩；两个录音按钮等宽；ASR 状态单行省略；文本框缩到 56px；示例标签改为**单行横向滑动**；顶栏收紧避免「设置」被挤成竖排；多人结果卡片窄屏单列。
- **操作按钮吸底**：`.input-actions` 在手机上为 `position: sticky; bottom: 8px` 的浮条（半透明底 + 圆角阴影），「听一听」`flex: 1` 高 46px——在输入面板里不用翻到最底下也能点。
- **防溢出**：`.col-main` 改为 `grid-template-columns: minmax(0, 1fr)`（原来的隐式 `auto` 列会被横滑示例条的 max-content 撑宽），`.input-panel / #singlePane / #chatPane` 加 `min-width: 0`。
- **结果自动滚入视野**：`renderResult / renderChatResult / renderMultiResult / renderError` 末尾调用 `revealResultOnMobile()`，≤640px 时 `scrollIntoView` 到结果面板。
- **试听音频时长修正（0.8.3）**：`applyDecodedVoice()` 不再把 MediaRecorder 录出来的 webm blob 交给 `<audio id="audioPreview">`（webm 容器缺时长元数据，手机 WebView 播放器会显示成 `0:00 / 0:50` 之类），改为用解码后的 16k 样本经 `samplesToWavBlob()` 重新封成 WAV 作为试听源。实测假麦克风录 2.9 秒：`audioPreview.duration = 2.94`、blob 为 `audio/wav`（94KB），与「2.9 秒」一致。
- 实测（390×844 无头 Chrome）：输入面板高度 987 → 609px；「听一听」从文档 y=973（首屏外）提前到 y=565，宽 254px、首屏可见；点示例分析后 `scrollY=695`、结果面板 `top=0`，`scrollWidth == innerWidth` 无横向溢出；截图检查顶栏/上传区/复选框/示例条/结果卡排版正常。

## 性能优化（0.8.2）

- **服务端改用原生多线程 `sherpa-onnx-node@2.0.4`**（`lib/sherpa-node.mjs` 优先加载，缺失/平台不支持时退回 WASM 包 `sherpa-onnx`；两者都列在 `dependencies`）。本机实测同一份模型：
  | 场景 | WASM 单线程（0.8.0/0.8.1） | 原生多线程（0.8.2） |
  |---|---|---|
  | 16s 双人对话：分离 + 4 段转写 | 3.2–4.9s | **0.70s**（首次进程内还含 ~1.9s 模型加载） |
  | 56.9s 四人对话：分离 + 10 段转写 | 14–17.5s | **3.35s** |
  - 线程数 `min(4, floor(核数/2))`；`/api/asr-status` 顶层新增 `runtime`（`'native'`=原生多线程 / `'wasm'`=单线程兜底 / `''` 都没有）、`package`、`threads`、`sensevoice`（以前只有 `asr` 与 `diarization`，`runtime/threads` 只在 `sherpaStatus()` 里，0.8.2 的接口漏了，现补上）。
  - 分离分段模型换 **int8 版 pyannote**（`model.int8.onnx` 1.47MB，替换 5.72MB fp32）：四人中文样例 4 人 10 段时间戳差异 ≤0.3s、结果一致；App assets 文件名 `pyannote-segmentation-3-0-int8.onnx`。
- **App**：`SenseVoicePlugin` 线程数从固定 2 改为 `min(4, 核数/2)`（SenseVoice + 分段 + 声纹）；新增 `warmup({ diarization? })` 后台预热——页面加载时预热 SenseVoice、勾选多人对话时预热分离模型，首次点「听一听」不用再等模型加载。
- **LLM 并行**：多人对话的「整体互动」与逐人精修并行发出（服务端 `handleDiarize` 与页面 `buildMultiResult` 都改），少等一轮 LLM。
- **浏览器内 Whisper 多线程**：`server.mjs` 统一加 `Cross-Origin-Opener-Policy: same-origin` / `Cross-Origin-Embedder-Policy: require-corp` / `Cross-Origin-Resource-Policy: same-origin`；`asr-worker.mjs` 在 `crossOriginIsolated` 时把 ORT `numThreads` 设为 `min(4, 核数-1)`，纯静态托管无这些响应头时自动退回单线程（实测本地带隔离头时 `crossOriginIsolated=true`、浏览器 Whisper 识别正常，0 控制台报错）。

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
├─ lib/                   # 纯 ESM，浏览器与 Node 共用（页面通过 /lib/*.mjs 直接 import）
│  ├─ rules.mjs          # 文字规则引擎 + 统一评分/卡片组装 composeResult
│  ├─ prosody.mjs        # 语气分析：逐帧测量、prosody 统计、语气 → 提示信号
│  ├─ chat.mjs           # 聊天记录：解析、逐条规则 + 上下文修正、说话人聚合、关键片段
│  ├─ llm.mjs            # LLM 层：单句 prompt、聊天概览 prompt、chatCompletion（可换传输层）、结果合并
│  ├─ pipeline.mjs       # 共享编排：单句 / 语气 / 聊天 + LLM 合并（服务端与浏览器都调它）
│  ├─ audio-prep.mjs     # 送 ASR 前的静音裁剪 / 停顿压缩 / 峰值归一化（不改语气分析用的原始采样）
│  ├─ asr-fix.mjs        # 规则层 ASR 同音字修正（离线可用）
│  ├─ sherpa-node.mjs    # 服务端本机 SenseVoice 转写 + 说话人分离（Node 版 sherpa-onnx；/api/asr 回退与 /api/diarize 用它）
│  └─ asr.mjs            # Node 用：本机 ASR 客户端（PCM → WAV → 8790）
├─ public/
│  ├─ index.html
│  ├─ style.css
│  ├─ app.js             # ES module：输入、语音解码与录音、结果渲染；直接调 lib/pipeline.mjs
│  ├─ asr-browser.mjs    # 浏览器端 ASR 主线程封装
│  └─ asr-worker.mjs     # 模块 Worker：transformers.js + onnxruntime-web(wasm) 跑 Whisper
├─ scripts/build-web.mjs # 组装 dist/：默认网页版（Whisper+vendor）；--app 为 App 版（仅 SenseVoice）
├─ scripts/fetch-native-assets.mjs # 下载 AAR 与 SenseVoice int8 模型（大文件，不入 git）
├─ capacitor.config.json # Capacitor 配置（appId com.asirpt.humanhear，webDir dist）
├─ android/              # Capacitor Android 工程（含 SystemAudio 系统音插件、SenseVoicePlugin 端侧 ASR）
├─ node_modules/         # /vendor 静态文件与 Capacitor 依赖（不进 git）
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

## 测试

```bash
npm test        # = node tests/run-tests.mjs
```

[`tests/run-tests.mjs`](./tests/run-tests.mjs) 是零依赖的 Node 单测（离线，不需要模型/网络/浏览器），当前 19 项全过，覆盖：

- `lib/rules.mjs`：手打 vs `fromAsr` 的标点习惯规则（`period-short` / `ellipsis` / `qmark-multi` / `excl-multi` 只在手打时生效；词句类规则照旧）；语音分析 `fromAsr=true` 时保留语气类 cue、去掉 `period-short`；
- `lib/asr-fix.mjs`：`applyAsrFixes` 同音字修正（你慢吧/改天在说/在见/好把…，正常用法不误伤）、`stripAsrTrailingPeriod` 句尾句号剥离（保留 `？` 与小数点）；
- `lib/audio-prep.mjs`：`prepareForAsr` 静音裁剪 / 长停顿压缩 / 峰值归一（增益封顶 8 倍）、原始采样不被改动、整段静音判定、`floatsToPcm16`；
- `lib/llm.mjs` + `lib/pipeline.mjs`：mock `setLLMTransport` 测 `correctAsrText`（正常纠错、去「修正后：」前缀、解释性输出放弃）与 `processVoiceWithLLM`（纠错→重算→出卡、纠错失败不影响卡片、纠错回带句号被剥离且不算改动、LLM 提示词在 ASR 场景带“标点由识别模型自动添加”的说明）。

依赖 228MB 模型 / 原生库 / 浏览器的集成验证（SenseVoice、说话人分离、无头 Chrome 端到端）不在仓内单测里，做法见上文各节“本机实测”说明。

## API

- `GET /api/health` → `{ ok, name, version }`
- `POST /api/analyze` `{ text, llm?: { baseUrl, apiKey, model } }` → `{ ok, result, llmError }`
- `POST /api/analyze-voice` `{ audio: base64(Int16LE mono 16k), text?, asr?, llm? }` → `{ ok, result, llmError }`
  - `text` 非空：以手填文字为准，不调用 ASR；`text` 为空且 `asr !== false`：自动 ASR 转写
  - `result.asr` 为识别结果（`text / language / segments / backend`），`result.asrWarning` 为失败原因
- `POST /api/analyze-chat` `{ raw, llm? }` → `{ ok, result }`
  - `result`: `{ mode:'chat', source, count, speakersCount, messages[], speakers[], highlights[], overview?, llmError }`
  - 解析失败 / 超过 200 条返回 400 与原因；`llm` 存在时自动走「精判 + 概览」，失败只记在 `llmError`，结果仍是规则版
- `POST /api/asr` `{ audio: base64(Int16LE mono 16k) }` → `{ ok, asr: { text, language, segments, backend } }` 或 `{ ok:false, error }`（优先走本机 8790 Whisper；8790 没开时自动改用本机 `sherpa-onnx` + SenseVoice，返回 `backend: 'sherpa-onnx · SenseVoice (server)'`；都不可用才报错）
- `POST /api/diarize` `{ audio: base64(Int16LE mono 16k), numSpeakers?, threshold?, llm? }` → `{ ok, result, llmError }`
  - `result`: `{ kind:'multi', durationSec, speakerCount, segmentCount, segments:[{start,end,speaker,text,emotion,event}], speakers:[{id,label,segmentCount,totalSec,text,result,llmError}], overview?, backend, elapsedMs }`
  - 音频 1.5–180 秒；分离/转写用本机 sherpa-onnx（模型缺失时返回 `{ ok:false, error }` 说明缺什么）
- `POST /api/llm-chat` `{ llm, system, user, temperature?, timeoutMs?, maxTokens? }` → `{ ok, content }` 或 `{ ok:false, error }`（本机 LLM 代理，绕开浏览器 CORS）
- `GET /api/asr-status` → `{ ok, asr: { ok, backend, model, error?, source: 'whisper-8790'|'sensevoice-local'|'' }, diarization: { ok, model, error, ready }, runtime: 'native'|'wasm'|'', package, threads, sensevoice: { ok, model, error, ready } }`
  - `runtime/package/threads/sensevoice` 是服务端本机 sherpa-onnx 的运行时信息（与 `sherpaStatus()` 一致）：`native` = 原生多线程包 `sherpa-onnx-node`，`wasm` = 单线程兜底包，空串 = 两个包都没装；不加载模型也能返回
- `GET /api/hf/<repo>/<path>` → 浏览器内 Whisper 的模型文件代理（只放行 `onnx-community|Xenova` 的 `whisper-tiny|base|small`，缓存到 `data/models/`）
- 静态：`GET /lib/<name>.mjs`（分析内核）、`GET /vendor/transformers/*`、`GET /vendor/ort/*`（来自 node_modules，供浏览器内 Whisper 使用）
- `POST /api/test-llm` `{ llm }` → `{ ok, model, reply }` 或 `{ ok: false, error }`

## 安全边界

- 服务只监听 `127.0.0.1`，**不要直接暴露到公网**，也不要用反代把它挂到公网。
- 所有请求先过 **Host 白名单**：只认 `127.0.0.1` / `localhost` / `[::1]` 以及 `HOST` 实际绑定的地址；`Host: evil.example` 这类 DNS rebinding 直接 403。确实要经受信反代 / Tailscale 访问时，启动加 `ALLOWED_HOSTS=你的域名`（逗号分隔多个，只写主机名）显式放行；反代转发过来的 `Host` 里的端口要和页面 `Origin` 的端口一致（非默认端口尤其注意），否则会被同源校验拒绝。
- 带了 `Origin` 的请求按**完整 origin** 校验：协议（loopback 只接受 http）、主机名、端口都要与 `Host` 一致；别的端口上的本机页面（如 `Origin: http://127.0.0.1:9999`）、跨站页面、`Origin: null` 都是 403；`/api/*` 的 POST 还要求 `Content-Type: application/json`（否则 415）。curl 等不带 Origin 的本地脚本不受影响。
- `llm.baseUrl` 是使用者自己填的，服务端会向它发请求——这等于一个受控的对外请求口，只适合在本机/可信环境自用。

## 许可

[MIT](./LICENSE) © 2026 asIrPt

语气测量的构念口径参考 [asIrPt/AI-hear](https://github.com/asIrPt/AI-hear)（MIT）的 `prosody-core`；SenseVoice、sherpa-onnx、pyannote segmentation、3D-Speaker 等模型与依赖遵循各自的上游许可。