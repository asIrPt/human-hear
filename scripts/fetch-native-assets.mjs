// 下载构建 Android 包 / 服务端本机 ASR + 说话人分离所需的原生资源（体积大，不入 git）：
//   - android/app/libs/sherpa-onnx-2.0.4.aar   ← GitHub Release
//   - data/models/sherpa/sense-voice/{model.int8.onnx,tokens.txt} ← hf-mirror
//   - data/models/sherpa/diarization/…（pyannote segmentation-3 + 3D-Speaker campplus 声纹）
// 已存在就跳过；用法：node scripts/fetch-native-assets.mjs
import { mkdir, writeFile, stat, copyFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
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
  {
    dest: path.join(root, 'data', 'models', 'sherpa', 'diarization', '3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx'),
    url: 'https://hf-mirror.com/csukuangfj/speaker-embedding-models/resolve/main/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx',
    minBytes: 20 * 1024 * 1024,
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

// pyannote segmentation-3 只提供 tar.bz2：下载后用系统 tar 解压，取出 model.onnx
const diarDir = path.join(root, 'data', 'models', 'sherpa', 'diarization');
const segDir = path.join(diarDir, 'sherpa-onnx-pyannote-segmentation-3-0');
const segModel = path.join(segDir, 'model.onnx');
if (existsSync(segModel)) {
  const st = await stat(segModel);
  console.log('[assets] exists, skip: pyannote-segmentation-3-0/model.onnx', (st.size / 1048576).toFixed(1) + 'MB');
} else {
  const tarPath = path.join(diarDir, 'sherpa-onnx-pyannote-segmentation-3-0.tar.bz2');
  console.log('[assets] downloading: sherpa-onnx-pyannote-segmentation-3-0.tar.bz2');
  const resp = await fetch('https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2');
  if (!resp.ok) throw new Error(`下载失败 pyannote tar: HTTP ${resp.status}`);
  const buf = Buffer.from(await resp.arrayBuffer());
  await mkdir(diarDir, { recursive: true });
  await writeFile(tarPath, buf);
  const r = spawnSync('tar', ['-xjf', tarPath, '-C', diarDir], { stdio: 'inherit' });
  if (r.status !== 0 || !existsSync(segModel)) throw new Error('pyannote tar 解压失败：请确认系统有 tar（Windows 10+ / Linux / macOS 自带）');
  await rm(tarPath, { force: true });
  console.log('[assets] saved: pyannote-segmentation-3-0/model.onnx');
}
console.log('[assets] done');
