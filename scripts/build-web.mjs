// 组装 dist/：
//   默认（网页 / 纯静态）：public + lib + vendor(transformers/ort) + Whisper base 模型
//   --app（Capacitor Android 包）：public + lib + SenseVoice 模型（给原生 sherpa-onnx 插件用；不再带 Whisper/vendor，省 ~150MB）
import { cpSync, mkdirSync, existsSync, rmSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const forApp = process.argv.includes('--app');

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

// 1) 页面与共享分析内核
cpSync(path.join(root, 'public'), dist, { recursive: true });
cpSync(path.join(root, 'lib'), path.join(dist, 'lib'), {
  recursive: true,
  filter: (s) => s.endsWith('.mjs') || statSync(s).isDirectory(),
});

if (forApp) {
  // App：只带 SenseVoice 模型（assets/public/models/sense-voice/…）
  const svSrc = path.join(root, 'data', 'models', 'sherpa', 'sense-voice');
  const svDst = path.join(dist, 'models', 'sense-voice');
  if (existsSync(path.join(svSrc, 'model.int8.onnx')) && existsSync(path.join(svSrc, 'tokens.txt'))) {
    mkdirSync(svDst, { recursive: true });
    cpSync(path.join(svSrc, 'model.int8.onnx'), path.join(svDst, 'model.int8.onnx'));
    cpSync(path.join(svSrc, 'tokens.txt'), path.join(svDst, 'tokens.txt'));
  } else {
    console.warn('[build-web] 缺少 data/models/sherpa/sense-voice/{model.int8.onnx,tokens.txt}，App 内 SenseVoice 不可用（先运行 node scripts/fetch-native-assets.mjs）');
  }
  // 多人对话：pyannote 分段 + 3D-Speaker campplus 声纹（给原生说话人分离用）
  const segSrc = path.join(root, 'data', 'models', 'sherpa', 'diarization', 'sherpa-onnx-pyannote-segmentation-3-0', 'model.int8.onnx');
  const segSrcFp32 = path.join(root, 'data', 'models', 'sherpa', 'diarization', 'sherpa-onnx-pyannote-segmentation-3-0', 'model.onnx');
  const segPick = existsSync(segSrc) ? segSrc : segSrcFp32;
  const embSrc = path.join(root, 'data', 'models', 'sherpa', 'diarization', '3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx');
  const diarDst = path.join(dist, 'models', 'sense-voice', 'diarization');
  if (existsSync(segPick) && existsSync(embSrc)) {
    mkdirSync(diarDst, { recursive: true });
    cpSync(segPick, path.join(diarDst, 'pyannote-segmentation-3-0-int8.onnx'));
    cpSync(embSrc, path.join(diarDst, '3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx'));
  } else {
    console.warn('[build-web] 缺少说话人分离模型（pyannote-segmentation / campplus），App 内多人对话分离不可用（先运行 node scripts/fetch-native-assets.mjs）');
  }
  console.log('[build-web] app dist ready (SenseVoice + diarization models):', dist);
} else {
  // 2) 浏览器内 Whisper 的库文件
  const tfDist = path.join(root, 'node_modules', '@huggingface', 'transformers', 'dist');
  mkdirSync(path.join(dist, 'vendor', 'transformers'), { recursive: true });
  for (const f of readdirSync(tfDist)) {
    if (f === 'transformers.min.js' || /^ort-wasm.*\.(mjs|wasm)$/.test(f)) {
      cpSync(path.join(tfDist, f), path.join(dist, 'vendor', 'transformers', f));
    }
  }
  const ortDist = path.join(root, 'node_modules', 'onnxruntime-web', 'dist');
  mkdirSync(path.join(dist, 'vendor', 'ort'), { recursive: true });
  for (const f of readdirSync(ortDist)) {
    if (/^ort-wasm-simd-threaded.*\.(mjs|wasm)$/.test(f)) {
      cpSync(path.join(ortDist, f), path.join(dist, 'vendor', 'ort', f));
    }
  }

  // 3) Whisper base q8 模型：models/<repo>/<files>，与 worker 的 modelHost + '{model}/' 模板对应
  const modelSrc = path.join(root, 'data', 'models', 'onnx-community', 'whisper-base', 'resolve', 'main');
  const modelDst = path.join(dist, 'models', 'onnx-community', 'whisper-base');
  if (existsSync(modelSrc)) {
    cpSync(modelSrc, modelDst, { recursive: true });
  } else {
    console.warn('[build-web] 缺少 data/models/.../whisper-base：网页版浏览器内 ASR 不可用（先用网页版生成一次模型缓存）');
  }
  console.log('[build-web] web dist ready (Whisper + vendor):', dist);
}
