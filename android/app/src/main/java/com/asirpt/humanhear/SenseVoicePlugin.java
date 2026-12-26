package com.asirpt.humanhear;

import android.content.res.AssetManager;
import android.util.Base64;
import android.util.Log;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.k2fsa.sherpa.onnx.FeatureConfig;
import com.k2fsa.sherpa.onnx.OfflineModelConfig;
import com.k2fsa.sherpa.onnx.OfflineRecognizer;
import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig;
import com.k2fsa.sherpa.onnx.OfflineRecognizerResult;
import com.k2fsa.sherpa.onnx.OfflineSenseVoiceModelConfig;
import com.k2fsa.sherpa.onnx.OfflineStream;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 端侧中文/多语种 ASR：sherpa-onnx + SenseVoice-small（int8 ONNX，打包在 assets/public/models/sense-voice/）。
 * JS 桥：window.Capacitor.Plugins.SenseVoice
 *   status()               → { available, state: idle|loading|ready|error, error }
 *   transcribe({ audio })  → audio 为 base64(Int16LE mono 16k)，返回 { text, lang, emotion, event, elapsedMs }
 * 模型首次识别时从 APK assets 加载（懒加载）；识别在单线程后台池执行，不阻塞 WebView。
 */
@CapacitorPlugin(name = "SenseVoice")
public class SenseVoicePlugin extends Plugin {
    private static final String TAG = "SenseVoicePlugin";
    private static final String MODEL_ASSET = "public/models/sense-voice/model.int8.onnx";
    private static final String TOKENS_ASSET = "public/models/sense-voice/tokens.txt";
    private static final int SAMPLE_RATE = 16000;

    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private OfflineRecognizer recognizer = null;
    private String initError = null;
    private String state = "idle"; // idle | loading | ready | error

    private static String stripTag(String s) {
        if (s == null) return "";
        return s.replace("<|", "").replace("|>", "").trim();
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
            model.setNumThreads(2);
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

    @PluginMethod
    public void status(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("available", true);
        ret.put("state", state);
        ret.put("error", initError != null ? initError : "");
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
            byte[] pcm = Base64.decode(audio, Base64.DEFAULT);
            int n = pcm.length / 2;
            samples = new float[n];
            for (int i = 0; i < n; i++) {
                int lo = pcm[2 * i] & 0xff;
                int hi = pcm[2 * i + 1];
                short s = (short) ((hi << 8) | lo);
                samples[i] = s / 32768.0f;
            }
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
        }
        super.handleOnDestroy();
    }
}
