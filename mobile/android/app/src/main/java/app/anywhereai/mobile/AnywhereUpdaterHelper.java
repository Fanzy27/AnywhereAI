package app.anywhereai.mobile;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.net.URI;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Pure Java helpers for AnywhereAI Android in-app APK updater (URL validation, mirror candidate
 * resolution, SHA-256 verification, filename sanitization, and version-code downgrade checks).
 * Kept free of Android framework dependencies so JUnit tests exercise every branch on the JVM.
 */
public final class AnywhereUpdaterHelper {
    public static final long MAX_APK_BYTES = 300L * 1024L * 1024L;
    public static final List<String> DEFAULT_MIRROR_FALLBACKS = Collections.unmodifiableList(
        Arrays.asList("https://ghfast.top/", "https://gh-proxy.com/")
    );

    private static final Pattern SHA256_RE = Pattern.compile("^[0-9a-fA-F]{64}$");
    private static final Pattern GITHUB_DOWNLOAD_RE = Pattern.compile(
        "^https://(?:github\\.com|raw\\.githubusercontent\\.com|objects\\.githubusercontent\\.com|release-assets\\.githubusercontent\\.com)/.*",
        Pattern.CASE_INSENSITIVE
    );

    private AnywhereUpdaterHelper() {}

    public static boolean isValidSha256Hex(String raw) {
        return raw != null && SHA256_RE.matcher(raw.trim()).matches();
    }

    public static boolean isSafeDownloadUrl(String rawUrl, boolean allowLoopbackHttp) {
        if (rawUrl == null) return false;
        String trimmed = rawUrl.trim();
        if (trimmed.isEmpty() || trimmed.length() > 2048) return false;
        for (int i = 0; i < trimmed.length(); i++) {
            char c = trimmed.charAt(i);
            if (c <= 0x20 || c == 0x7f) return false;
        }
        URI uri;
        try {
            uri = URI.create(trimmed);
        } catch (IllegalArgumentException e) {
            return false;
        }
        if (uri.getRawUserInfo() != null && !uri.getRawUserInfo().isEmpty()) return false;
        String scheme = uri.getScheme();
        String host = uri.getHost();
        if (scheme == null || host == null || host.isEmpty()) return false;
        if ("https".equalsIgnoreCase(scheme)) return true;
        if (allowLoopbackHttp && "http".equalsIgnoreCase(scheme)) {
            String lower = host.toLowerCase(Locale.ROOT);
            return "127.0.0.1".equals(lower) || "localhost".equals(lower) || "::1".equals(lower) || "[::1]".equals(lower);
        }
        return false;
    }

    public static String normalizeMirrorPrefix(String raw) {
        if (raw == null) return "";
        String s = raw.trim();
        if (s.length() < 8 || s.length() > 512) return "";
        if (!isSafeDownloadUrl(s, false)) return "";
        return s.endsWith("/") ? s : (s + "/");
    }

    public static List<String> buildCandidateUrls(
        List<String> rawUrls,
        String explicitMirrorPrefix,
        List<String> mirrorFallbacks,
        boolean allowLoopbackHttp
    ) {
        Set<String> out = new LinkedHashSet<>();
        String explicit = normalizeMirrorPrefix(explicitMirrorPrefix);
        List<String> fallbacks = mirrorFallbacks != null ? mirrorFallbacks : DEFAULT_MIRROR_FALLBACKS;

        if (rawUrls == null) return new ArrayList<>();
        for (String raw : rawUrls) {
            if (raw == null) continue;
            String url = raw.trim();
            if (!isSafeDownloadUrl(url, allowLoopbackHttp)) continue;
            boolean isGh = GITHUB_DOWNLOAD_RE.matcher(url).matches();
            if (!isGh) {
                out.add(url);
                continue;
            }
            if (!explicit.isEmpty()) {
                String mirrored = explicit + url;
                if (isSafeDownloadUrl(mirrored, allowLoopbackHttp)) out.add(mirrored);
                out.add(url);
            } else {
                out.add(url);
                for (String fb : fallbacks) {
                    String norm = normalizeMirrorPrefix(fb);
                    if (!norm.isEmpty()) {
                        String mirrored = norm + url;
                        if (isSafeDownloadUrl(mirrored, allowLoopbackHttp)) out.add(mirrored);
                    }
                }
            }
        }
        return new ArrayList<>(out);
    }

    public static String sanitizeFilename(String raw, String fallback) {
        String base = (raw == null || raw.trim().isEmpty()) ? fallback : raw.trim();
        int slash = Math.max(base.lastIndexOf('/'), base.lastIndexOf('\\'));
        if (slash >= 0) base = base.substring(slash + 1);
        String cleaned = base.replaceAll("[^A-Za-z0-9._-]", "_");
        while (cleaned.startsWith(".")) cleaned = cleaned.substring(1);
        if (cleaned.isEmpty()) cleaned = fallback;
        if (!cleaned.toLowerCase(Locale.ROOT).endsWith(".apk")) {
            cleaned = cleaned + ".apk";
        }
        return cleaned;
    }

    public static String toHexLower(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(Character.forDigit((b >> 4) & 0xf, 16));
            sb.append(Character.forDigit(b & 0xf, 16));
        }
        return sb.toString();
    }

    public static String computeFileSha256(File file) throws IOException {
        MessageDigest md;
        try {
            md = MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 unavailable", e);
        }
        byte[] buf = new byte[16 * 1024];
        try (FileInputStream in = new FileInputStream(file)) {
            int n;
            while ((n = in.read(buf)) > 0) {
                md.update(buf, 0, n);
            }
        }
        return toHexLower(md.digest());
    }

    public static boolean isAcceptableArchiveVersion(long archiveVersionCode, long currentVersionCode) {
        return archiveVersionCode > 0 && archiveVersionCode >= currentVersionCode;
    }

    public static String extractHost(String url) {
        try {
            String host = URI.create(url).getHost();
            return host != null ? host : "";
        } catch (IllegalArgumentException e) {
            return "";
        }
    }
}
