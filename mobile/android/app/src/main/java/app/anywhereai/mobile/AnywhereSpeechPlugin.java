package app.anywhereai.mobile;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.util.ArrayList;

/**
 * Local on-device speech recognition plugin for AnywhereAI Android.
 *
 * Privacy guarantee: strictly uses Android 13+ (API 33+) {@link SpeechRecognizer#createOnDeviceSpeechRecognizer}
 * so recorded audio NEVER leaves the phone to Google or any third-party cloud service.
 * On older Android builds or ROMs without an installed on-device speech pack, returns
 * `on_device_unavailable` so the web layer can fall back to user's own self-hosted AnywhereAI Hub
 * (over WebView audio capture) or display an explicit prompt.
 */
@CapacitorPlugin(
    name = "AnywhereSpeech",
    permissions = {
        @Permission(strings = { Manifest.permission.RECORD_AUDIO }, alias = "microphone")
    }
)
public class AnywhereSpeechPlugin extends Plugin {
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private SpeechRecognizer recognizer;
    private boolean active = false;
    private boolean userStopped = false;
    private String latestPartial = "";
    private String pendingLanguage = "zh-CN";

    private boolean hasMicrophoneHardware() {
        PackageManager pm = getContext().getPackageManager();
        return pm == null || pm.hasSystemFeature(PackageManager.FEATURE_MICROPHONE);
    }

    private boolean isOnDeviceAvailable() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return false;
        try {
            return SpeechRecognizer.isOnDeviceRecognitionAvailable(getContext());
        } catch (Throwable ignored) {
            return false;
        }
    }

    private String micPermissionName() {
        PermissionState st = getPermissionState("microphone");
        if (st == PermissionState.GRANTED) return "granted";
        if (st == PermissionState.DENIED) return "denied";
        return "prompt";
    }

    @PluginMethod
    public void getCapabilities(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("platform", "android");
        ret.put("hasMicrophone", hasMicrophoneHardware());
        ret.put("onDeviceAvailable", hasMicrophoneHardware() && isOnDeviceAvailable());
        ret.put("micPermission", micPermissionName());
        call.resolve(ret);
    }

    @PluginMethod
    public void requestMicrophonePermission(PluginCall call) {
        if (!hasMicrophoneHardware()) {
            call.reject("No microphone hardware available", "device_missing");
            return;
        }
        if (getPermissionState("microphone") == PermissionState.GRANTED) {
            JSObject ret = new JSObject();
            ret.put("granted", true);
            ret.put("status", "granted");
            call.resolve(ret);
            return;
        }
        requestPermissionForAlias("microphone", call, "micPermissionOnlyCallback");
    }

    @PermissionCallback
    private void micPermissionOnlyCallback(PluginCall call) {
        boolean granted = getPermissionState("microphone") == PermissionState.GRANTED;
        JSObject ret = new JSObject();
        ret.put("granted", granted);
        ret.put("status", micPermissionName());
        call.resolve(ret);
    }

    @PluginMethod
    public void start(PluginCall call) {
        if (!hasMicrophoneHardware()) {
            call.reject("No microphone detected", "device_missing");
            return;
        }
        String rawLang = call.getString("language", "zh-CN");
        pendingLanguage = (rawLang != null && !rawLang.trim().isEmpty()) ? rawLang.trim() : "zh-CN";
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            requestPermissionForAlias("microphone", call, "startAfterPermissionCallback");
            return;
        }
        beginOnDeviceRecognition(call);
    }

    @PermissionCallback
    private void startAfterPermissionCallback(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            call.reject("Microphone permission denied", "permission");
            return;
        }
        beginOnDeviceRecognition(call);
    }

    private void beginOnDeviceRecognition(PluginCall call) {
        if (!isOnDeviceAvailable()) {
            call.reject("On-device speech recognition is not available on this Android device", "on_device_unavailable");
            return;
        }
        mainHandler.post(() -> {
            destroyRecognizerLocked();
            try {
                Context ctx = getContext();
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
                    call.reject("On-device speech recognition requires Android 13+", "on_device_unavailable");
                    return;
                }
                SpeechRecognizer rec = SpeechRecognizer.createOnDeviceSpeechRecognizer(ctx);
                recognizer = rec;
                active = true;
                userStopped = false;
                latestPartial = "";

                rec.setRecognitionListener(new RecognitionListener() {
                    @Override
                    public void onReadyForSpeech(Bundle params) {
                        notifyListeners("speechReady", new JSObject());
                    }

                    @Override
                    public void onBeginningOfSpeech() {}

                    @Override
                    public void onRmsChanged(float rmsdB) {
                        // Android rmsdB is roughly [-2, 10]; map cleanly into [0, 1].
                        float norm = Math.max(0f, Math.min(1f, (rmsdB + 2f) / 12f));
                        JSObject payload = new JSObject();
                        payload.put("level", norm);
                        notifyListeners("speechLevel", payload);
                    }

                    @Override
                    public void onBufferReceived(byte[] buffer) {}

                    @Override
                    public void onEndOfSpeech() {}

                    @Override
                    public void onError(int error) {
                        if (!active) return;
                        String fallbackText = latestPartial.trim();
                        destroyRecognizerLocked();
                        if ((error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT) && !fallbackText.isEmpty()) {
                            JSObject ok = new JSObject();
                            ok.put("text", fallbackText);
                            notifyListeners("speechResult", ok);
                            return;
                        }
                        JSObject errObj = new JSObject();
                        errObj.put("code", mapAndroidSpeechError(error));
                        errObj.put("message", "Android speech error " + error);
                        notifyListeners("speechError", errObj);
                    }

                    @Override
                    public void onResults(Bundle results) {
                        if (!active) return;
                        String text = extractBestTranscript(results);
                        if (text.isEmpty()) text = latestPartial.trim();
                        destroyRecognizerLocked();
                        if (text.isEmpty()) {
                            JSObject errObj = new JSObject();
                            errObj.put("code", "silent");
                            errObj.put("message", "No speech recognized");
                            notifyListeners("speechError", errObj);
                            return;
                        }
                        JSObject ok = new JSObject();
                        ok.put("text", text);
                        notifyListeners("speechResult", ok);
                    }

                    @Override
                    public void onPartialResults(Bundle partialResults) {
                        if (!active) return;
                        String text = extractBestTranscript(partialResults);
                        if (!text.isEmpty()) {
                            latestPartial = text;
                            JSObject payload = new JSObject();
                            payload.put("text", text);
                            notifyListeners("speechPartial", payload);
                        }
                    }

                    @Override
                    public void onEvent(int eventType, Bundle params) {}
                });

                Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
                intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
                intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, pendingLanguage);
                intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
                intent.putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true);
                intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
                rec.startListening(intent);

                JSObject started = new JSObject();
                started.put("onDevice", true);
                call.resolve(started);
            } catch (Throwable err) {
                destroyRecognizerLocked();
                call.reject(err.getMessage() != null ? err.getMessage() : "Failed to start speech recognizer", "failed");
            }
        });
    }

    @PluginMethod
    public void stop(PluginCall call) {
        mainHandler.post(() -> {
            userStopped = true;
            if (recognizer != null && active) {
                try {
                    recognizer.stopListening();
                } catch (Throwable ignored) {
                    destroyRecognizerLocked();
                }
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        mainHandler.post(() -> {
            destroyRecognizerLocked();
            call.resolve();
        });
    }

    @Override
    protected void handleOnDestroy() {
        mainHandler.post(this::destroyRecognizerLocked);
        super.handleOnDestroy();
    }

    private void destroyRecognizerLocked() {
        active = false;
        userStopped = false;
        latestPartial = "";
        if (recognizer != null) {
            try { recognizer.cancel(); } catch (Throwable ignored) {}
            try { recognizer.destroy(); } catch (Throwable ignored) {}
            recognizer = null;
        }
    }

    private static String extractBestTranscript(Bundle bundle) {
        if (bundle == null) return "";
        ArrayList<String> list = bundle.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
        if (list == null || list.isEmpty()) return "";
        String first = list.get(0);
        return first == null ? "" : first.trim();
    }

    private static String mapAndroidSpeechError(int error) {
        switch (error) {
            case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS:
                return "permission";
            case SpeechRecognizer.ERROR_AUDIO:
                return "device_missing";
            case SpeechRecognizer.ERROR_NO_MATCH:
            case SpeechRecognizer.ERROR_SPEECH_TIMEOUT:
                return "silent";
            case SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED:
            case SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE:
                return "language_unsupported";
            case SpeechRecognizer.ERROR_RECOGNIZER_BUSY:
            case SpeechRecognizer.ERROR_CLIENT:
                return "interrupted";
            case SpeechRecognizer.ERROR_NETWORK:
            case SpeechRecognizer.ERROR_NETWORK_TIMEOUT:
            case SpeechRecognizer.ERROR_SERVER:
            case SpeechRecognizer.ERROR_SERVER_DISCONNECTED:
                return "on_device_unavailable";
            default:
                return "failed";
        }
    }
}
