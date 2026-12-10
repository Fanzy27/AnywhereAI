package app.anywhereai.mobile;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONException;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Native Android in-app APK updater plugin for AnywhereAI.
 *
 * Security invariants:
 * - Downloads strictly over HTTPS (with mirror fallback + connect/read timeouts; never WebView CORS).
 * - Manually validates every HTTP redirect target (blocks HTTPS -> HTTP downgrade redirects).
 * - Strictly verifies exact SHA-256 checksum BEFORE staging or launching the installer.
 * - Strictly verifies APK packageName parity and non-downgrade versionCode via PackageManager.
 * - Hands off to the Android system package installer via scoped FileProvider URI.
 */
@CapacitorPlugin(name = "AnywhereUpdater")
public class AnywhereUpdaterPlugin extends Plugin {
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int READ_TIMEOUT_MS = 25_000;
    private static final int MAX_REDIRECTS = 5;
    private static final String PREFS_NAME = "anywhereai_updater";
    private static final String KEY_STAGED_PATH = "staged_apk_path";
    private static final String KEY_STAGED_SHA256 = "staged_apk_sha256";
    private static final String KEY_STAGED_VERSION = "staged_apk_version";

    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final AtomicBoolean downloading = new AtomicBoolean(false);
    private final AtomicBoolean cancelRequested = new AtomicBoolean(false);
    private final AtomicReference<HttpURLConnection> activeConnection = new AtomicReference<>(null);
    private final AtomicReference<File> stagedApkFile = new AtomicReference<>(null);
    private final AtomicReference<String> stagedApkSha256 = new AtomicReference<>(null);
    private final AtomicReference<String> stagedApkVersion = new AtomicReference<>(null);

    @Override
    public void load() {
        super.load();
        restoreStagedApk();
    }

    private SharedPreferences getPrefs() {
        Context ctx = getContext();
        return ctx != null ? ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE) : null;
    }

    private void persistStagedApk(File apkFile, String sha256, String version) {
        stagedApkFile.set(apkFile);
        stagedApkSha256.set(sha256);
        stagedApkVersion.set(version);
        SharedPreferences prefs = getPrefs();
        if (prefs != null) {
            prefs.edit()
                .putString(KEY_STAGED_PATH, apkFile.getAbsolutePath())
                .putString(KEY_STAGED_SHA256, sha256)
                .putString(KEY_STAGED_VERSION, version != null ? version : "")
                .apply();
        }
    }

    private void clearStagedApk() {
        stagedApkFile.set(null);
        stagedApkSha256.set(null);
        stagedApkVersion.set(null);
        SharedPreferences prefs = getPrefs();
        if (prefs != null) {
            prefs.edit()
                .remove(KEY_STAGED_PATH)
                .remove(KEY_STAGED_SHA256)
                .remove(KEY_STAGED_VERSION)
                .apply();
        }
    }

    private void restoreStagedApk() {
        try {
            SharedPreferences prefs = getPrefs();
            if (prefs == null) return;
            String path = prefs.getString(KEY_STAGED_PATH, null);
            String sha = prefs.getString(KEY_STAGED_SHA256, null);
            String ver = prefs.getString(KEY_STAGED_VERSION, "");
            if (path == null || !AnywhereUpdaterHelper.isValidSha256Hex(sha)) {
                clearStagedApk();
                return;
            }
            File updatesDir = getUpdatesDir();
            if (updatesDir == null) return;
            File candidate = new File(path);
            if (!candidate.isFile()) {
                clearStagedApk();
                return;
            }
            String canonicalDir = updatesDir.getCanonicalPath();
            String canonicalFile = candidate.getCanonicalPath();
            if (!canonicalFile.startsWith(canonicalDir + File.separator)) {
                clearStagedApk();
                return;
            }
            // If the app already upgraded to this or a newer versionCode, prune the stale APK automatically.
            long archiveCode = readArchiveVersionCode(candidate);
            long currentCode = getCurrentVersionCode();
            if (archiveCode <= 0 || (currentCode > 0 && archiveCode <= currentCode)) {
                //noinspection ResultOfMethodCallIgnored
                candidate.delete();
                clearStagedApk();
                return;
            }
            stagedApkFile.set(candidate);
            stagedApkSha256.set(sha.trim().toLowerCase(Locale.ROOT));
            stagedApkVersion.set(ver != null && !ver.trim().isEmpty() ? ver.trim() : null);
        } catch (Throwable ignored) {
            clearStagedApk();
        }
    }

    private long readArchiveVersionCode(File apkFile) {
        Context ctx = getContext();
        if (ctx == null) return -1;
        try {
            PackageInfo archiveInfo = ctx.getPackageManager().getPackageArchiveInfo(apkFile.getAbsolutePath(), 0);
            if (archiveInfo == null || !ctx.getPackageName().equals(archiveInfo.packageName)) return -1;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                return archiveInfo.getLongVersionCode();
            }
            @SuppressWarnings("deprecation")
            long code = archiveInfo.versionCode;
            return code;
        } catch (Throwable ignored) {
            return -1;
        }
    }

    private boolean isDebuggable() {
        Context ctx = getContext();
        return ctx != null && (ctx.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
    }

    private boolean canInstallPackages() {
        Context ctx = getContext();
        if (ctx == null) return false;
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return true;
        try {
            return ctx.getPackageManager().canRequestPackageInstalls();
        } catch (Throwable ignored) {
            return false;
        }
    }

    private long getCurrentVersionCode() {
        Context ctx = getContext();
        if (ctx == null) return 0;
        try {
            PackageInfo info = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                return info.getLongVersionCode();
            }
            @SuppressWarnings("deprecation")
            long code = info.versionCode;
            return code;
        } catch (Throwable ignored) {
            return 0;
        }
    }

    private String getCurrentVersionName() {
        Context ctx = getContext();
        if (ctx == null) return "";
        try {
            PackageInfo info = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            return info.versionName != null ? info.versionName : "";
        } catch (Throwable ignored) {
            return "";
        }
    }

    private File getUpdatesDir() {
        Context ctx = getContext();
        if (ctx == null) return null;
        File dir = new File(ctx.getCacheDir(), "updates");
        if (!dir.exists()) {
            //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
        }
        return dir;
    }

    @PluginMethod
    public void getCapabilities(PluginCall call) {
        Context ctx = getContext();
        JSObject ret = new JSObject();
        ret.put("supported", true);
        ret.put("platform", "android");
        ret.put("canRequestPackageInstalls", canInstallPackages());
        ret.put("packageName", ctx != null ? ctx.getPackageName() : "");
        ret.put("versionName", getCurrentVersionName());
        ret.put("versionCode", getCurrentVersionCode());
        File staged = stagedApkFile.get();
        boolean hasStaged = staged != null && staged.isFile() && AnywhereUpdaterHelper.isValidSha256Hex(stagedApkSha256.get());
        if (!hasStaged && staged != null) {
            clearStagedApk();
        }
        ret.put("hasStagedApk", hasStaged);
        if (hasStaged && stagedApkVersion.get() != null) {
            ret.put("stagedVersion", stagedApkVersion.get());
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void openInstallPermissionSettings(PluginCall call) {
        Context ctx = getContext();
        if (ctx == null) {
            call.reject("Context unavailable", "E_UPDATE_CONTEXT_MISSING");
            return;
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            JSObject ret = new JSObject();
            ret.put("opened", false);
            ret.put("alreadyGranted", true);
            call.resolve(ret);
            return;
        }
        try {
            Intent intent = new Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:" + ctx.getPackageName())
            );
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(intent);
            JSObject ret = new JSObject();
            ret.put("opened", true);
            ret.put("alreadyGranted", canInstallPackages());
            call.resolve(ret);
        } catch (Throwable err) {
            call.reject("Failed to open install permission settings: " + err.getMessage(), "E_UPDATE_SETTINGS_FAILED");
        }
    }

    @PluginMethod
    public void cancelDownload(PluginCall call) {
        cancelRequested.set(true);
        HttpURLConnection conn = activeConnection.getAndSet(null);
        if (conn != null) {
            try {
                conn.disconnect();
            } catch (Throwable ignored) {}
        }
        JSObject ret = new JSObject();
        ret.put("canceled", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void installDownloaded(PluginCall call) {
        if (downloading.get()) {
            call.reject("Update download already in progress", "E_UPDATE_IN_PROGRESS");
            return;
        }
        if (executor.isShutdown()) {
            call.reject("Updater shutting down", "E_UPDATE_INSTALL_FAILED");
            return;
        }
        File apkFile = stagedApkFile.get();
        String expectedSha = stagedApkSha256.get();
        if (apkFile == null || !apkFile.isFile() || !AnywhereUpdaterHelper.isValidSha256Hex(expectedSha)) {
            clearStagedApk();
            call.reject("No verified APK ready to install", "E_UPDATE_NOT_READY");
            return;
        }
        if (!canInstallPackages()) {
            JSObject ret = new JSObject();
            ret.put("ok", true);
            ret.put("launchedInstaller", false);
            ret.put("needsInstallPermission", true);
            call.resolve(ret);
            return;
        }
        executor.execute(() -> {
            try {
                String actualSha = AnywhereUpdaterHelper.computeFileSha256(apkFile);
                if (!actualSha.equalsIgnoreCase(expectedSha)) {
                    //noinspection ResultOfMethodCallIgnored
                    apkFile.delete();
                    clearStagedApk();
                    call.reject("Staged APK failed SHA-256 re-verification", "E_UPDATE_CHECKSUM_MISMATCH");
                    return;
                }
                String verifyErr = verifyApkArchive(apkFile);
                if (verifyErr != null) {
                    //noinspection ResultOfMethodCallIgnored
                    apkFile.delete();
                    clearStagedApk();
                    call.reject(verifyErr, "E_UPDATE_BUNDLE_INVALID");
                    return;
                }
                launchSystemInstaller(apkFile);
                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("launchedInstaller", true);
                ret.put("needsInstallPermission", false);
                call.resolve(ret);
            } catch (Throwable err) {
                call.reject("Failed to launch installer: " + err.getMessage(), "E_UPDATE_INSTALL_FAILED");
            }
        });
    }

    @PluginMethod
    public void downloadAndInstall(PluginCall call) {
        if (!downloading.compareAndSet(false, true)) {
            call.reject("Update download already in progress", "E_UPDATE_IN_PROGRESS");
            return;
        }
        cancelRequested.set(false);

        String expectedSha = call.getString("sha256", "");
        if (!AnywhereUpdaterHelper.isValidSha256Hex(expectedSha)) {
            downloading.set(false);
            call.reject("Valid 64-char SHA-256 checksum is required for in-app APK update", "E_UPDATE_MISSING_CHECKSUM");
            return;
        }
        final String expectedShaLower = expectedSha.trim().toLowerCase(Locale.ROOT);
        final String version = call.getString("version", "latest");
        final String mirrorPrefix = call.getString("mirrorPrefix", "");
        final String filename = AnywhereUpdaterHelper.sanitizeFilename(
            call.getString("filename", "AnywhereAI-android.apk"),
            "AnywhereAI-android.apk"
        );

        List<String> rawUrls = new ArrayList<>();
        JSArray urlsArr = call.getArray("urls");
        if (urlsArr != null) {
            for (int i = 0; i < urlsArr.length(); i++) {
                try {
                    String u = urlsArr.getString(i);
                    if (u != null && !u.trim().isEmpty()) rawUrls.add(u.trim());
                } catch (JSONException ignored) {}
            }
        }
        String singleUrl = call.getString("url");
        if (singleUrl != null && !singleUrl.trim().isEmpty()) {
            rawUrls.add(singleUrl.trim());
        }

        final boolean allowLoopback = isDebuggable();
        final List<String> candidates = AnywhereUpdaterHelper.buildCandidateUrls(
            rawUrls,
            mirrorPrefix,
            AnywhereUpdaterHelper.DEFAULT_MIRROR_FALLBACKS,
            allowLoopback
        );
        if (candidates.isEmpty()) {
            downloading.set(false);
            call.reject("No safe HTTPS download URL provided", "E_UPDATE_URL_INVALID");
            return;
        }
        if (executor.isShutdown()) {
            downloading.set(false);
            call.reject("Updater shutting down", "E_UPDATE_DOWNLOAD_FAILED");
            return;
        }
        clearStagedApk();

        executor.execute(() -> {
            File updatesDir = getUpdatesDir();
            if (updatesDir == null) {
                downloading.set(false);
                call.reject("Context unavailable", "E_UPDATE_CONTEXT_MISSING");
                return;
            }
            String safeVer = version != null ? version.replaceAll("[^0-9A-Za-z._-]", "_") : "latest";
            File finalFile = new File(updatesDir, safeVer + "-" + filename);
            File partFile = new File(updatesDir, safeVer + "-" + filename + ".part");
            try {
                boolean downloadedOk = false;
                String actualSha = null;
                Exception lastErr = null;

                for (String candidateUrl : candidates) {
                    if (cancelRequested.get()) break;
                    try {
                        if (partFile.exists()) {
                            //noinspection ResultOfMethodCallIgnored
                            partFile.delete();
                        }
                        actualSha = streamDownloadWithRedirects(candidateUrl, partFile, allowLoopback);
                        downloadedOk = true;
                        break;
                    } catch (Exception err) {
                        lastErr = err;
                        if (partFile.exists()) {
                            //noinspection ResultOfMethodCallIgnored
                            partFile.delete();
                        }
                        if (cancelRequested.get()) break;
                    }
                }

                if (cancelRequested.get()) {
                    if (partFile.exists()) {
                        //noinspection ResultOfMethodCallIgnored
                        partFile.delete();
                    }
                    JSObject ret = new JSObject();
                    ret.put("ok", false);
                    ret.put("canceled", true);
                    call.resolve(ret);
                    return;
                }

                if (!downloadedOk || actualSha == null) {
                    String detail = lastErr != null && lastErr.getMessage() != null ? lastErr.getMessage() : "Download failed";
                    call.reject(detail, "E_UPDATE_DOWNLOAD_FAILED");
                    return;
                }

                long partLen = partFile.length();
                emitPhase("verifying", 100, partLen, partLen, 0, "");

                if (!actualSha.equalsIgnoreCase(expectedShaLower)) {
                    //noinspection ResultOfMethodCallIgnored
                    partFile.delete();
                    call.reject("APK SHA-256 verification failed", "E_UPDATE_CHECKSUM_MISMATCH");
                    return;
                }

                if (finalFile.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    finalFile.delete();
                }
                if (!partFile.renameTo(finalFile)) {
                    //noinspection ResultOfMethodCallIgnored
                    partFile.delete();
                    call.reject("Failed to stage downloaded APK", "E_UPDATE_STAGE_FAILED");
                    return;
                }

                String verifyErr = verifyApkArchive(finalFile);
                if (verifyErr != null) {
                    //noinspection ResultOfMethodCallIgnored
                    finalFile.delete();
                    call.reject(verifyErr, "E_UPDATE_BUNDLE_INVALID");
                    return;
                }

                if (cancelRequested.get()) {
                    //noinspection ResultOfMethodCallIgnored
                    finalFile.delete();
                    JSObject ret = new JSObject();
                    ret.put("ok", false);
                    ret.put("canceled", true);
                    call.resolve(ret);
                    return;
                }

                // Clean up older APKs in cacheDir/updates and persist staged metadata across permission restarts
                cleanupOldApks(updatesDir, finalFile);
                persistStagedApk(finalFile, expectedShaLower, version);

                if (!canInstallPackages()) {
                    JSObject ret = new JSObject();
                    ret.put("ok", true);
                    ret.put("launchedInstaller", false);
                    ret.put("needsInstallPermission", true);
                    call.resolve(ret);
                    return;
                }

                launchSystemInstaller(finalFile);
                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("launchedInstaller", true);
                ret.put("needsInstallPermission", false);
                call.resolve(ret);
            } catch (Throwable err) {
                if (partFile.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    partFile.delete();
                }
                clearStagedApk();
                call.reject(
                    err.getMessage() != null ? err.getMessage() : "APK update failed",
                    "E_UPDATE_DOWNLOAD_FAILED"
                );
            } finally {
                activeConnection.set(null);
                downloading.set(false);
            }
        });
    }

    private String streamDownloadWithRedirects(String startUrl, File destFile, boolean allowLoopback) throws Exception {
        String currentUrl = startUrl;
        HttpURLConnection conn = null;
        try {
            for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
                if (cancelRequested.get()) throw new IOException("Canceled");
                if (!AnywhereUpdaterHelper.isSafeDownloadUrl(currentUrl, allowLoopback)) {
                    throw new IOException("Unsafe redirect URL");
                }
                conn = (HttpURLConnection) new URL(currentUrl).openConnection();
                activeConnection.set(conn);
                conn.setRequestMethod("GET");
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
                conn.setReadTimeout(READ_TIMEOUT_MS);
                conn.setRequestProperty("User-Agent", "AnywhereAI-Android/" + getCurrentVersionName());

                int code = conn.getResponseCode();
                if (code == HttpURLConnection.HTTP_MOVED_PERM
                    || code == HttpURLConnection.HTTP_MOVED_TEMP
                    || code == HttpURLConnection.HTTP_SEE_OTHER
                    || code == 307
                    || code == 308) {
                    String location = conn.getHeaderField("Location");
                    conn.disconnect();
                    activeConnection.set(null);
                    if (location == null || location.trim().isEmpty()) {
                        throw new IOException("Redirect missing Location header");
                    }
                    URL resolved = new URL(new URL(currentUrl), location.trim());
                    currentUrl = resolved.toString();
                    continue;
                }
                if (code < 200 || code >= 300) {
                    throw new IOException("HTTP " + code);
                }

                long totalBytes = Build.VERSION.SDK_INT >= Build.VERSION_CODES.N
                    ? conn.getContentLengthLong()
                    : conn.getContentLength();
                if (totalBytes > AnywhereUpdaterHelper.MAX_APK_BYTES) {
                    throw new IOException("APK exceeds maximum allowed size");
                }

                String sourceHost = AnywhereUpdaterHelper.extractHost(startUrl);
                MessageDigest md = MessageDigest.getInstance("SHA-256");
                long received = 0;
                long startedAt = System.currentTimeMillis();
                long lastEmitAt = 0;
                byte[] buf = new byte[16 * 1024];

                try (InputStream in = conn.getInputStream(); FileOutputStream out = new FileOutputStream(destFile)) {
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        if (cancelRequested.get()) throw new IOException("Canceled");
                        received += n;
                        if (received > AnywhereUpdaterHelper.MAX_APK_BYTES) {
                            throw new IOException("APK exceeds maximum allowed size");
                        }
                        md.update(buf, 0, n);
                        out.write(buf, 0, n);
                        long now = System.currentTimeMillis();
                        if (now - lastEmitAt >= 150 || (totalBytes > 0 && received >= totalBytes)) {
                            lastEmitAt = now;
                            double elapsedSec = Math.max(0.1, (now - startedAt) / 1000.0);
                            int pct = totalBytes > 0 ? Math.min(99, (int) Math.round((received * 100.0) / totalBytes)) : 0;
                            long bps = Math.round(received / elapsedSec);
                            emitPhase("downloading", pct, received, Math.max(totalBytes, 0), bps, sourceHost);
                        }
                    }
                    out.flush();
                }
                return AnywhereUpdaterHelper.toHexLower(md.digest());
            }
            throw new IOException("Too many redirects");
        } finally {
            if (conn != null) {
                try {
                    conn.disconnect();
                } catch (Throwable ignored) {}
            }
            activeConnection.set(null);
        }
    }

    private String verifyApkArchive(File apkFile) {
        Context ctx = getContext();
        if (ctx == null) return "Context unavailable";
        PackageManager pm = ctx.getPackageManager();
        PackageInfo archiveInfo = pm.getPackageArchiveInfo(apkFile.getAbsolutePath(), 0);
        if (archiveInfo == null || archiveInfo.packageName == null) {
            return "Downloaded file is not a valid Android APK";
        }
        if (!ctx.getPackageName().equals(archiveInfo.packageName)) {
            return "APK package mismatch: expected " + ctx.getPackageName() + ", got " + archiveInfo.packageName;
        }
        long archiveVerCode;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            archiveVerCode = archiveInfo.getLongVersionCode();
        } else {
            @SuppressWarnings("deprecation")
            long code = archiveInfo.versionCode;
            archiveVerCode = code;
        }
        long currentVerCode = getCurrentVersionCode();
        if (!AnywhereUpdaterHelper.isAcceptableArchiveVersion(archiveVerCode, currentVerCode)) {
            return "Refusing APK downgrade (archive versionCode " + archiveVerCode + " < current " + currentVerCode + ")";
        }
        return null;
    }

    private void launchSystemInstaller(File apkFile) {
        Context ctx = getContext();
        if (ctx == null) {
            throw new IllegalStateException("Context unavailable");
        }
        String authority = ctx.getPackageName() + ".fileprovider";
        Uri contentUri = FileProvider.getUriForFile(ctx, authority, apkFile);
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(contentUri, "application/vnd.android.package-archive");
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        ctx.startActivity(intent);
    }

    private void cleanupOldApks(File dir, File keep) {
        File[] files = dir.listFiles();
        if (files == null) return;
        for (File f : files) {
            if (!f.equals(keep) && f.isFile()) {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            }
        }
    }

    private void emitPhase(String phase, int percent, long receivedBytes, long totalBytes, long bytesPerSecond, String source) {
        JSObject payload = new JSObject();
        payload.put("phase", phase);
        payload.put("percent", percent);
        payload.put("receivedBytes", receivedBytes);
        payload.put("totalBytes", totalBytes);
        payload.put("bytesPerSecond", bytesPerSecond);
        payload.put("source", source);
        notifyListeners("downloadProgress", payload);
    }

    @Override
    protected void handleOnDestroy() {
        cancelRequested.set(true);
        HttpURLConnection conn = activeConnection.getAndSet(null);
        if (conn != null) {
            try { conn.disconnect(); } catch (Throwable ignored) {}
        }
        executor.shutdownNow();
        super.handleOnDestroy();
    }
}
