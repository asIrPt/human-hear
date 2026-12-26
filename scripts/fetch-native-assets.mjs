// 下载构建 Android 包所需的原生资源（体积大，不入 git）：
//   - android/app/libs/sherpa-onnx-2.0.4.aar   ← GitHub Release
//   - data/models/sherpa/sense-voice/model.int8.onnx + tokens.txt ← hf-mirror
// 已存在就跳过；用法：node scripts/fetch-native-assets.mjs
import { mkdir, writeFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tasks = [
  {
    dest: path.join(root, 'android', 'app', 'libs', 'sherpa-onnx-2.0.4.aar'),
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4/sherpa-onnx-2.0.4.aar',
    minBytes: 30 * 1024 * 1024,
  },
  {
    dest: path.join(root, 'data', 'models', 'sherpa', 'sense-voice', 'model.int8.onnx'),
    url: 'https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.int8.onnx',
    minBytes: 100 * 1024 * 1024,
  },
  {
    dest: path.join(root, 'data', 'models', 'sherpa', 'sense-voice', 'tokens.txt'),
    url: 'https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt',
    minBytes: 100 * 1024,
  },
];

for (const t of tasks) {
  const name = path.basename(t.dest);
  try {
    const st = await stat(t.dest);
    if (st.size >= t.minBytes) {
      console.log('[assets] exists, skip:', name, (st.size / 1048576).toFixed(1) + 'MB');
      continue;
    }
  } catch {}
  console.log('[assets] downloading:', name);
  const resp = await fetch(t.url);
  if (!resp.ok) throw new Error(`下载失败 ${name}: HTTP ${resp.status}`);
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length < t.minBytes) throw new Error(`下载不完整 ${name}: ${buf.length} bytes`);
  await mkdir(path.dirname(t.dest), { recursive: true });
  await writeFile(t.dest, buf);
  console.log('[assets] saved:', name, (buf.length / 1048576).toFixed(1) + 'MB');
}
console.log('[assets] done');
