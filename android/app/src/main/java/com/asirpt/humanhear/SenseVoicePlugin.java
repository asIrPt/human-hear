package com.asirpt.humanhear;

import android.content.res.AssetManager;
import android.util.Base64;
import android.util.Log;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.k2fsa.sherpa.onnx.FastClusteringConfig;
import com.k2fsa.sherpa.onnx.FeatureConfig;
import com.k2fsa.sherpa.onnx.OfflineModelConfig;
import com.k2fsa.sherpa.onnx.OfflineRecognizer;
import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig;
import com.k2fsa.sherpa.onnx.OfflineRecognizerResult;
import com.k2fsa.sherpa.onnx.OfflineSenseVoiceModelConfig;
import com.k2fsa.sherpa.onnx.OfflineSpeakerDiarization;
import com.k2fsa.sherpa.onnx.OfflineSpeakerDiarizationConfig;
import com.k2fsa.sherpa.onnx.OfflineSpeakerDiarizationSegment;
import com.k2fsa.sherpa.onnx.OfflineSpeakerSegmentationModelConfig;
import com.k2fsa.sherpa.onnx.OfflineSpeakerSegmentationPyannoteModelConfig;
import com.k2fsa.sherpa.onnx.OfflineStream;
import com.k2fsa.sherpa.onnx.SpeakerEmbeddingExtractorConfig;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 端侧中文/多语种 ASR + 说话人分离：sherpa-onnx + SenseVoice-small（int8 ONNX，assets/public/models/sense-voice/）。
 * JS 桥：window.Capacitor.Plugins.SenseVoice
 *   status()                 → { available, state, error, diarization: { available, state, error } }
 *   transcribe({ audio })    → audio 为 base64(Int16LE mono 16k)，返回 { text, lang, emotion, event, elapsedMs }
 *   diarize({ audio, numSpeakers }) → 说话人分离 + 逐段转写，返回 { segments:[{start,end,speaker,text,lang,emotion,event}],
 *                                speakerCount, durationSec, elapsedMs, backend }；numSpeakers=0 自动判断人数
 * 模型首次使用时从 APK assets 懒加载；识别/分离都在单线程后台池执行，不阻塞 WebView。
 */
@CapacitorPlugin(name = "SenseVoice")
public class SenseVoicePlugin extends Plugin {
    private static final String TAG = "SenseVoicePlugin";
    private static final String MODEL_ASSET = "public/models/sense-voice/model.int8.onnx";
    private static final String TOKENS_ASSET = "public/models/sense-voice/tokens.txt";
    private static final String DIAR_SEG_ASSET = "public/models/sense-voice/diarization/pyannote-segmentation-3-0-int8.onnx";
    private static final String DIAR_EMB_ASSET = "public/models/sense-voice/diarization/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx";
    private static final String DIAR_BACKEND = "sherpa-onnx · SenseVoice + pyannote + campplus";
    private static final int SAMPLE_RATE = 16000;

    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private OfflineRecognizer recognizer = null;
    private String initError = null;
    private String state = "idle"; // idle | loading | ready | error

    private OfflineSpeakerDiarization diarizer = null;
    private String diarError = null;
    private String diarState = "idle"; // idle | loading | ready | error
    private String diarCfgKey = "";

    private static String stripTag(String s) {
        if (s == null) return "";
        return s.replace("<|", "").replace("|>", "").trim();
    }

    // CPU 线程数：一半核心、封顶 4（比原来的固定 2 线程快；WASM 版无意义，这里跑的是原生库）
    private static int ioThreads() {
        int n = Runtime.getRuntime().availableProcessors();
        return Math.max(1, Math.min(4, n / 2));
    }

    private static float[] decodePcm(String audio) {
        byte[] pcm = Base64.decode(audio, Base64.DEFAULT);
        int n = pcm.length / 2;
        float[] samples = new float[n];
        for (int i = 0; i < n; i++) {
            int lo = pcm[2 * i] & 0xff;
            int hi = pcm[2 * i + 1];
            short s = (short) ((hi << 8) | lo);
            samples[i] = s / 32768.0f;
        }
        return samples;
    }

    private synchronized OfflineRecognizer ensureRecognizer() {
        if (recognizer != null) return recognizer;
        if (initError != null) throw new IllegalStateException(initError);
        state = "loading";
        long t0 = System.currentTimeMillis();
        try {
            AssetManager assets = getContext().getAssets();
            FeatureConfig feat = new FeatureConfig();
            feat.setSampleRate(SAMPLE_RATE);
            feat.setFeatureDim(80);

            OfflineSenseVoiceModelConfig sv = new OfflineSenseVoiceModelConfig();
            sv.setModel(MODEL_ASSET);
            sv.setLanguage("zh");
            sv.setUseInverseTextNormalization(true);

            OfflineModelConfig model = new OfflineModelConfig();
            model.setSenseVoice(sv);
            model.setTokens(TOKENS_ASSET);
            model.setNumThreads(ioThreads());
            model.setProvider("cpu");
            model.setDebug(false);

            OfflineRecognizerConfig cfg = new OfflineRecognizerConfig();
            cfg.setFeatConfig(feat);
            cfg.setModelConfig(model);
            cfg.setDecodingMethod("greedy_search");

            recognizer = new OfflineRecognizer(assets, cfg);
            state = "ready";
            initError = null;
            Log.i(TAG, "SenseVoice ready in " + (System.currentTimeMillis() - t0) + "ms");
            return recognizer;
        } catch (Throwable t) {
            initError = "SenseVoice 模型加载失败：" + (t.getMessage() != null ? t.getMessage() : t.toString());
            state = "error";
            Log.e(TAG, initError, t);
            throw new IllegalStateException(initError, t);
        }
    }

    private static OfflineSpeakerDiarizationConfig buildDiarConfig(int numClusters, float threshold) {
        OfflineSpeakerSegmentationPyannoteModelConfig pyannote =
                new OfflineSpeakerSegmentationPyannoteModelConfig(DIAR_SEG_ASSET, 0.1f);
        OfflineSpeakerSegmentationModelConfig seg =
                new OfflineSpeakerSegmentationModelConfig(pyannote, ioThreads(), false, "cpu");
        SpeakerEmbeddingExtractorConfig emb =
                new SpeakerEmbeddingExtractorConfig(DIAR_EMB_ASSET, ioThreads(), false, "cpu");
        FastClusteringConfig cluster = new FastClusteringConfig(numClusters, threshold, false);
        return new OfflineSpeakerDiarizationConfig(seg, emb, cluster, 0.3f, 0.5f);
    }

    private synchronized OfflineSpeakerDiarization ensureDiarizer(int numClusters, float threshold) {
        String key = numClusters + "|" + threshold;
        if (diarizer != null) {
            if (!key.equals(diarCfgKey)) {
                try {
                    diarizer.setConfig(buildDiarConfig(numClusters, threshold));
                    diarCfgKey = key;
                } catch (Throwable t) {
                    Log.w(TAG, "diarizer setConfig failed, keep previous config", t);
                }
            }
            return diarizer;
        }
        if (diarError != null) throw new IllegalStateException(diarError);
        diarState = "loading";
        long t0 = System.currentTimeMillis();
        try {
            AssetManager assets = getContext().getAssets();
            diarizer = new OfflineSpeakerDiarization(assets, buildDiarConfig(numClusters, threshold));
            diarCfgKey = key;
            diarState = "ready";
            diarError = null;
            Log.i(TAG, "diarizer ready in " + (System.currentTimeMillis() - t0) + "ms sr=" + diarizer.sampleRate());
            return diarizer;
        } catch (Throwable t) {
            diarError = "说话人分离模型加载失败：" + (t.getMessage() != null ? t.getMessage() : t.toString());
            diarState = "error";
            Log.e(TAG, diarError, t);
            throw new IllegalStateException(diarError, t);
        }
    }

    @PluginMethod
    public void status(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("available", true);
        ret.put("state", state);
        ret.put("error", initError != null ? initError : "");
        JSObject d = new JSObject();
        d.put("available", true);
        d.put("state", diarState);
        d.put("error", diarError != null ? diarError : "");
        ret.put("diarization", d);
        call.resolve(ret);
    }

    /** 后台预热：提前加载 SenseVoice（可选连说话人分离模型一起），让首次「听一听」不用等模型加载 */
    @PluginMethod
    public void warmup(PluginCall call) {
        final boolean withDiarization = Boolean.TRUE.equals(call.getBoolean("diarization", false));
        executor.execute(() -> {
            try {
                synchronized (this) {
                    ensureRecognizer();
                    if (withDiarization) ensureDiarizer(-1, 0.5f);
                }
            } catch (Throwable t) {
                Log.w(TAG, "warmup failed", t);
            }
        });
        JSObject ret = new JSObject();
        ret.put("started", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void transcribe(PluginCall call) {
        String audio = call.getString("audio", "");
        if (audio == null || audio.isEmpty()) {
            call.reject("缺少音频数据");
            return;
        }

        final float[] samples;
        try {
            samples = decodePcm(audio);
        } catch (Exception e) {
            call.reject("音频数据解码失败：" + e.getMessage());
            return;
        }
        if (samples.length < SAMPLE_RATE / 2) {
            call.reject("音频太短了（至少 0.5 秒）");
            return;
        }

        executor.execute(() -> {
            try {
                long t0 = System.currentTimeMillis();
                JSObject ret = new JSObject();
                synchronized (this) {
                    OfflineRecognizer rec = ensureRecognizer();
                    OfflineStream stream = rec.createStream();
                    try {
                        stream.acceptWaveform(samples, SAMPLE_RATE);
                        rec.decode(stream);
                        OfflineRecognizerResult r = rec.getResult(stream);
                        ret.put("text", r.getText() != null ? r.getText().trim() : "");
                        ret.put("lang", stripTag(r.getLang()));
                        ret.put("emotion", stripTag(r.getEmotion()));
                        ret.put("event", stripTag(r.getEvent()));
                    } finally {
                        try {
                            stream.release();
                        } catch (Exception ignored) {
                        }
                    }
                }
                ret.put("elapsedMs", System.currentTimeMillis() - t0);
                call.resolve(ret);
            } catch (Throwable t) {
                Log.e(TAG, "transcribe failed", t);
                call.reject("SenseVoice 识别失败：" + (t.getMessage() != null ? t.getMessage() : t.toString()));
            }
        });
    }

    @PluginMethod
    public void diarize(PluginCall call) {
        String audio = call.getString("audio", "");
        if (audio == null || audio.isEmpty()) {
            call.reject("缺少音频数据");
            return;
        }
        Integer reqSpeakers = call.getInt("numSpeakers", 0);
        final int numClusters = (reqSpeakers != null && reqSpeakers >= 1) ? Math.min(8, reqSpeakers) : -1;

        final float[] samples;
        try {
            samples = decodePcm(audio);
        } catch (Exception e) {
            call.reject("音频数据解码失败：" + e.getMessage());
            return;
        }
        if (samples.length < (int) (SAMPLE_RATE * 1.5f)) {
            call.reject("多人对话录音太短了（至少 1.5 秒）");
            return;
        }

        executor.execute(() -> {
            try {
                long t0 = System.currentTimeMillis();
                JSONArray segsOut = new JSONArray();
                int speakerCount = 0;
                synchronized (this) {
                    OfflineSpeakerDiarization sd = ensureDiarizer(numClusters, 0.5f);
                    OfflineSpeakerDiarizationSegment[] raw = sd.process(samples);
                    // 相邻同说话人且间隔 <0.35s 的段合并（pyannote 偶尔会把一句话切碎）
                    List<float[]> merged = new ArrayList<>(); // {start, end, speaker}
                    for (OfflineSpeakerDiarizationSegment s : raw) {
                        float start = s.getStart();
                        float end = s.getEnd();
                        int spk = s.getSpeaker();
                        if (!merged.isEmpty()) {
                            float[] last = merged.get(merged.size() - 1);
                            if ((int) last[2] == spk && start - last[1] < 0.35f) {
                                last[1] = end;
                                continue;
                            }
                        }
                        merged.add(new float[]{start, end, (float) spk});
                    }
                    // 丢掉 <0.1s / 空文本段后再压紧说话人编号（按首次出现顺序 0..K-1）
                    Map<Integer, Integer> remap = new LinkedHashMap<>();
                    OfflineRecognizer rec = ensureRecognizer();
                    for (float[] m : merged) {
                        float start = m[0];
                        float end = m[1];
                        int spk = (int) m[2];
                        int a = Math.max(0, (int) Math.floor(start * SAMPLE_RATE));
                        int b = Math.min(samples.length, (int) Math.ceil(end * SAMPLE_RATE));
                        if (b - a < 1600) continue; // <0.1s
                        float[] sub = Arrays.copyOfRange(samples, a, b);
                        String text = "";
                        String lang = "";
                        String emotion = "";
                        String event = "";
                        OfflineStream stream = rec.createStream();
                        try {
                            stream.acceptWaveform(sub, SAMPLE_RATE);
                            rec.decode(stream);
                            OfflineRecognizerResult r = rec.getResult(stream);
                            text = r.getText() != null ? r.getText().trim().replaceAll("\\s+", " ") : "";
                            lang = stripTag(r.getLang());
                            emotion = stripTag(r.getEmotion());
                            event = stripTag(r.getEvent());
                        } finally {
                            try {
                                stream.release();
                            } catch (Exception ignored) {
                            }
                        }
                        if (text.isEmpty()) continue;
                        if (!remap.containsKey(spk)) remap.put(spk, remap.size());
                        JSONObject o = new JSONObject();
                        o.put("start", Math.round(start * 100.0) / 100.0);
                        o.put("end", Math.round(end * 100.0) / 100.0);
                        o.put("speaker", remap.get(spk));
                        o.put("text", text);
                        o.put("lang", lang);
                        o.put("emotion", emotion);
                        o.put("event", event);
                        segsOut.put(o);
                    }
                    speakerCount = remap.size();
                }
                JSObject ret = new JSObject();
                ret.put("segments", segsOut);
                ret.put("speakerCount", speakerCount);
                ret.put("durationSec", Math.round((samples.length * 1000.0 / SAMPLE_RATE)) / 1000.0);
                ret.put("elapsedMs", System.currentTimeMillis() - t0);
                ret.put("backend", DIAR_BACKEND);
                call.resolve(ret);
            } catch (Throwable t) {
                Log.e(TAG, "diarize failed", t);
                call.reject("说话人分离失败：" + (t.getMessage() != null ? t.getMessage() : t.toString()));
            }
        });
    }

    @Override
    protected void handleOnDestroy() {
        try {
            executor.shutdownNow();
        } catch (Exception ignored) {
        }
        synchronized (this) {
            try {
                if (recognizer != null) recognizer.release();
            } catch (Exception ignored) {
            }
            recognizer = null;
            try {
                if (diarizer != null) diarizer.release();
            } catch (Exception ignored) {
            }
            diarizer = null;
        }
        super.handleOnDestroy();
    }
}
