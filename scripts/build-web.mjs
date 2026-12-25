// 组装纯静态/打包用的 dist/：public + lib + vendor(transformers/ort) + Whisper 模型
import { cpSync, mkdirSync, existsSync, rmSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

// 1) 页面与共享分析内核
cpSync(path.join(root, 'public'), dist, { recursive: true });
cpSync(path.join(root, 'lib'), path.join(dist, 'lib'), {
  recursive: true,
  filter: (s) => s.endsWith('.mjs') || statSync(s).isDirectory(),
});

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
  console.warn('[build-web] 缺少 data/models/.../whisper-base：App 内 ASR 不可用（先用网页版生成一次模型缓存）');
}
console.log('[build-web] dist ready:', dist);
