package com.asirpt.humanhear;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioPlaybackCaptureConfiguration;
import android.media.AudioRecord;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.Base64;
import android.util.Log;

import androidx.annotation.Nullable;
import androidx.core.app.ServiceCompat;

import java.io.ByteArrayOutputStream;

/**
 * 用 MediaProjection + AudioPlaybackCapture（Android 10+）捕获"正在播放的媒体声音"。
 * 只能录到允许被捕获的用途（USAGE_MEDIA / USAGE_GAME / USAGE_UNKNOWN）；
 * 通话类（USAGE_VOICE_COMMUNICATION）默认录不到，这是系统限制。
 */
public class SystemAudioService extends Service {
    private static final String TAG = "SystemAudioService";
    public static final String ACTION_START = "com.asirpt.humanhear.SYS_AUDIO_START";
    public static final String ACTION_STOP = "com.asirpt.humanhear.SYS_AUDIO_STOP";
    private static final String CHANNEL_ID = "sys_audio";
    private static final int NOTIF_ID = 4107;
    public static final int SAMPLE_RATE = 16000;
    private static final int MAX_BYTES = SAMPLE_RATE * 2 * 180; // 3 分钟上限

    public interface Listener {
        void onEvent(boolean ok, String message);
    }

    public static volatile Listener startListener = null;
    public static volatile Listener stopListener = null;

    private static final Object LOCK = new Object();
    private static ByteArrayOutputStream sBuffer = null;
    private static volatile boolean sCapturing = false;
    private static volatile String sError = null;

    private MediaProjection projection = null;
    private AudioRecord record = null;
    private Thread readThread = null;
    private ByteArrayOutputStream buffer = null;
    private volatile boolean running = false;

    public static boolean isCapturing() {
        return sCapturing;
    }

    public static void beginSession() {
        synchronized (LOCK) {
            sBuffer = new ByteArrayOutputStream();
            sError = null;
        }
    }

    public static String takePcmBase64() {
        synchronized (LOCK) {
            if (sBuffer == null) return "";
            return Base64.encodeToString(sBuffer.toByteArray(), Base64.NO_WRAP);
        }
    }

    public static double durationSec() {
        synchronized (LOCK) {
            if (sBuffer == null) return 0;
            return sBuffer.size() / 2.0 / SAMPLE_RATE;
        }
    }

    public static String lastError() {
        return sError;
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;

        if (ACTION_STOP.equals(action)) {
            stopCapture(false);
            return START_NOT_STICKY;
        }

        if (ACTION_START.equals(action)) {
            try {
                // 放在 try 里：Android 14+ 若前台服务/权限/授权时序不满足，这里会抛 SecurityException，
                // 不能让异常把进程带崩，要把原因回传给页面
                startForegroundCompat();
                int resultCode = intent.getIntExtra("resultCode", 0);
                Intent data = intent.getParcelableExtra("data");
                if (data == null) throw new IllegalStateException("缺少录屏/录音授权数据");

                MediaProjectionManager mgr = (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);
                projection = mgr.getMediaProjection(resultCode, data);
                if (projection == null) throw new IllegalStateException("系统未返回 MediaProjection（授权可能已失效）");
                projection.registerCallback(new MediaProjection.Callback() {
                    @Override
                    public void onStop() {
                        Log.i(TAG, "MediaProjection stopped by system");
                        stopCapture(true);
                    }
                }, new Handler(Looper.getMainLooper()));

                AudioPlaybackCaptureConfiguration config = new AudioPlaybackCaptureConfiguration.Builder(projection)
                        .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                        .addMatchingUsage(AudioAttributes.USAGE_GAME)
                        .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
                        .build();
                AudioFormat format = new AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(SAMPLE_RATE)
                        .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                        .build();
                int minBuf = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
                int bufBytes = Math.max(minBuf > 0 ? minBuf : 3200, 6400);
                record = new AudioRecord.Builder()
                        .setAudioFormat(format)
                        .setBufferSizeInBytes(bufBytes)
                        .setAudioPlaybackCaptureConfig(config)
                        .build();
                if (record.getState() != AudioRecord.STATE_INITIALIZED) {
                    throw new IllegalStateException("AudioRecord 初始化失败（该设备或系统版本可能不支持捕获系统音频）");
                }

                buffer = new ByteArrayOutputStream();
                synchronized (LOCK) {
                    sBuffer = buffer;
                }
                running = true;
                sCapturing = true;
                record.startRecording();

                final AudioRecord rec = record;
                readThread = new Thread(() -> {
                    byte[] buf = new byte[3200];
                    try {
                        while (running) {
                            int n = rec.read(buf, 0, buf.length);
                            if (n > 0) {
                                synchronized (LOCK) {
                                    int room = MAX_BYTES - buffer.size();
                                    if (room > 0) buffer.write(buf, 0, Math.min(n, room));
                                }
                            } else if (n < 0) {
                                Log.w(TAG, "AudioRecord read error: " + n);
                                break;
                            }
                        }
                    } catch (Exception e) {
                        Log.w(TAG, "read loop failed", e);
                    }
                }, "SysAudioRead");
                readThread.start();

                Listener l = startListener;
                startListener = null;
                if (l != null) l.onEvent(true, "started");
            } catch (Exception e) {
                Log.e(TAG, "startCapture failed", e);
                String detail = e.getMessage() != null ? e.getMessage() : e.toString();
                sError = detail + "（" + e.getClass().getSimpleName() + "）";
                sCapturing = false;
                Listener l = startListener;
                startListener = null;
                if (l != null) l.onEvent(false, sError);
                try {
                    stopCapture(false);
                } catch (Exception ignored) {
                }
                try {
                    stopSelf();
                } catch (Exception ignored) {
                }
            }
            return START_NOT_STICKY;
        }
        return START_NOT_STICKY;
    }

    private void startForegroundCompat() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "系统音录制", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("录制正在播放的系统声音时显示的通知");
            nm.createNotificationChannel(ch);
        }
        Notification.Builder nb = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        nb.setSmallIcon(android.R.drawable.ic_btn_speak_now)
                .setContentTitle("居心可测 · 正在录制系统音")
                .setContentText("只捕获允许被录制的媒体声音，回到应用点「停止」即可结束")
                .setOngoing(true);
        ServiceCompat.startForeground(this, NOTIF_ID, nb.build(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
    }

    private void stopCapture(boolean systemStopped) {
        boolean wasRunning = sCapturing || running;
        running = false;
        sCapturing = false;

        AudioRecord rec = record;
        record = null;
        if (rec != null) {
            try {
                if (rec.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) rec.stop();
            } catch (Exception ignored) {
            }
            try {
                rec.release();
            } catch (Exception ignored) {
            }
        }

        Thread t = readThread;
        readThread = null;
        if (t != null) {
            try {
                t.join(300);
            } catch (InterruptedException ignored) {
            }
        }

        MediaProjection p = projection;
        projection = null;
        Listener l = stopListener;
        stopListener = null;
        try {
            if (p != null) p.stop();
        } catch (Exception ignored) {
        }

        if (wasRunning && l != null) l.onEvent(true, systemStopped ? "system-stopped" : "stopped");

        try {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        } catch (Exception ignored) {
        }
        stopSelf();
    }

    @Override
    public void onDestroy() {
        running = false;
        sCapturing = false;
        try {
            if (record != null) record.release();
        } catch (Exception ignored) {
        }
        record = null;
        try {
            if (projection != null) projection.stop();
        } catch (Exception ignored) {
        }
        projection = null;
        super.onDestroy();
    }
}
