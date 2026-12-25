package com.asirpt.humanhear;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;

import androidx.activity.result.ActivityResult;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * JS 桥：window.Capacitor.Plugins.SystemAudio
 *  - isSupported() → { supported }
 *  - start()       → 弹系统授权 → 启动前台服务开始捕获 → { started }
 *  - stop()        → 停止并返回 { pcmBase64, sampleRate, durationSec, endedEarly }
 */
@CapacitorPlugin(
        name = "SystemAudio",
        permissions = {
                @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO })
        }
)
public class SystemAudioPlugin extends Plugin {

    @PluginMethod
    public void isSupported(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("supported", Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q);
        ret.put("sdkInt", Build.VERSION.SDK_INT);
        ret.put("capturing", SystemAudioService.isCapturing());
        call.resolve(ret);
    }

    @PluginMethod
    public void start(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            call.reject("录制系统音需要 Android 10 及以上系统");
            return;
        }
        if (SystemAudioService.isCapturing()) {
            JSObject ret = new JSObject();
            ret.put("started", true);
            ret.put("already", true);
            call.resolve(ret);
            return;
        }
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            requestPermissionForAlias("microphone", call, "micPermissionCallback");
            return;
        }
        launchConsent(call);
    }

    @PermissionCallback
    private void micPermissionCallback(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) {
            launchConsent(call);
        } else {
            call.reject("没有录音权限（RECORD_AUDIO），无法捕获系统音频");
        }
    }

    private void launchConsent(PluginCall call) {
        try {
            MediaProjectionManager mgr = (MediaProjectionManager) getContext().getSystemService(Context.MEDIA_PROJECTION_SERVICE);
            Intent intent = mgr.createScreenCaptureIntent();
            startActivityForResult(call, intent, "captureResult");
        } catch (Exception e) {
            call.reject("无法打开系统录制授权弹窗：" + e.getMessage(), e);
        }
    }

    @ActivityCallback
    private void captureResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result == null || result.getResultCode() != android.app.Activity.RESULT_OK || result.getData() == null) {
            call.reject("用户取消或拒绝了系统录音授权");
            return;
        }
        try {
            final int resultCode = result.getResultCode();
            final Intent data = result.getData();
            SystemAudioService.beginSession();

            final Handler main = new Handler(Looper.getMainLooper());
            final boolean[] settled = { false };
            final Runnable timeout = () -> {
                if (settled[0]) return;
                settled[0] = true;
                SystemAudioService.startListener = null;
                if (SystemAudioService.isCapturing()) {
                    JSObject ret = new JSObject();
                    ret.put("started", true);
                    call.resolve(ret);
                } else {
                    call.reject("开启系统音录制超时：" + (SystemAudioService.lastError() != null ? SystemAudioService.lastError() : "系统没有开始捕获"));
                }
            };
            SystemAudioService.startListener = (ok, message) -> main.post(() -> {
                if (settled[0]) return;
                settled[0] = true;
                main.removeCallbacks(timeout);
                if (ok) {
                    JSObject ret = new JSObject();
                    ret.put("started", true);
                    call.resolve(ret);
                } else {
                    call.reject("开启系统音录制失败：" + message);
                }
            });
            main.postDelayed(timeout, 5000);

            Intent svc = new Intent(getContext(), SystemAudioService.class);
            svc.setAction(SystemAudioService.ACTION_START);
            svc.putExtra("resultCode", resultCode);
            svc.putExtra("data", data);
            ContextCompat.startForegroundService(getContext(), svc);
        } catch (Exception e) {
            call.reject("开启系统音录制失败：" + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        try {
            final Handler main = new Handler(Looper.getMainLooper());
            final boolean[] settled = { false };
            if (SystemAudioService.isCapturing()) {
                final Runnable timeout = () -> finishStop(call, settled, "timeout");
                SystemAudioService.stopListener = (ok, message) -> main.post(() -> finishStop(call, settled, message));
                Intent svc = new Intent(getContext(), SystemAudioService.class);
                svc.setAction(SystemAudioService.ACTION_STOP);
                getContext().startService(svc);
                main.postDelayed(timeout, 2500);
            } else {
                // 可能已被系统提前结束（用户点了通知栏/系统浮条停止），直接把已缓存的数据交回去
                finishStop(call, settled, "already-stopped");
            }
        } catch (Exception e) {
            call.reject("停止录制失败：" + e.getMessage(), e);
        }
    }

    private void finishStop(PluginCall call, boolean[] settled, String reason) {
        if (settled[0]) return;
        settled[0] = true;
        String pcm = SystemAudioService.takePcmBase64();
        JSObject ret = new JSObject();
        ret.put("pcmBase64", pcm);
        ret.put("sampleRate", SystemAudioService.SAMPLE_RATE);
        ret.put("durationSec", pcm.isEmpty() ? 0 : SystemAudioService.durationSec());
        ret.put("endedEarly", "system-stopped".equals(reason) || "already-stopped".equals(reason) || "timeout".equals(reason));
        String err = SystemAudioService.lastError();
        if (err != null && pcm.isEmpty()) ret.put("error", err);
        call.resolve(ret);
    }
}
