package app.anywhereai.mobile;

import org.junit.Test;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class AnywhereUpdaterHelperTest {
    @Test
    public void validatesSafeUrlsAndRejectsDowngradesOrCredentials() {
        assertTrue(AnywhereUpdaterHelper.isSafeDownloadUrl("https://github.com/Fanzy27/AnywhereAI/releases/download/v0.1.2/AnywhereAI-android.apk", false));
        assertFalse(AnywhereUpdaterHelper.isSafeDownloadUrl("http://github.com/Fanzy27/AnywhereAI/a.apk", false));
        assertFalse(AnywhereUpdaterHelper.isSafeDownloadUrl("https://user:pass@github.com/a.apk", false));
        assertFalse(AnywhereUpdaterHelper.isSafeDownloadUrl("javascript:alert(1)", false));
        assertFalse(AnywhereUpdaterHelper.isSafeDownloadUrl("http://127.0.0.1:8080/a.apk", false));
        assertTrue(AnywhereUpdaterHelper.isSafeDownloadUrl("http://127.0.0.1:8080/a.apk", true));
        assertFalse(AnywhereUpdaterHelper.isSafeDownloadUrl("http://10.0.0.1:8080/a.apk", true));
    }

    @Test
    public void buildsMirrorCandidatesInPriorityOrder() {
        String gh = "https://github.com/Fanzy27/AnywhereAI/releases/download/v0.1.2/AnywhereAI-android.apk";
        List<String> auto = AnywhereUpdaterHelper.buildCandidateUrls(
            Collections.singletonList(gh),
            "",
            Arrays.asList("https://ghfast.top/", "https://gh-proxy.com/"),
            false
        );
        assertEquals(Arrays.asList(
            gh,
            "https://ghfast.top/" + gh,
            "https://gh-proxy.com/" + gh
        ), auto);

        List<String> pinned = AnywhereUpdaterHelper.buildCandidateUrls(
            Collections.singletonList(gh),
            "https://mirror.example.com",
            Arrays.asList("https://ghfast.top/"),
            false
        );
        assertEquals(Arrays.asList(
            "https://mirror.example.com/" + gh,
            gh
        ), pinned);
    }

    @Test
    public void sanitizesFilenamesAgainstTraversal() {
        assertEquals("AnywhereAI-android.apk", AnywhereUpdaterHelper.sanitizeFilename("../../etc/AnywhereAI-android.apk", "fallback.apk"));
        assertEquals("bad_name.apk", AnywhereUpdaterHelper.sanitizeFilename("..bad name", "fallback.apk"));
        assertEquals("fallback.apk", AnywhereUpdaterHelper.sanitizeFilename("", "fallback.apk"));
    }

    @Test
    public void verifiesSha256AndArchiveVersionCodes() throws Exception {
        assertTrue(AnywhereUpdaterHelper.isValidSha256Hex("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"));
        assertFalse(AnywhereUpdaterHelper.isValidSha256Hex("not-hex"));
        assertTrue(AnywhereUpdaterHelper.isAcceptableArchiveVersion(103, 102));
        assertTrue(AnywhereUpdaterHelper.isAcceptableArchiveVersion(102, 102));
        assertFalse(AnywhereUpdaterHelper.isAcceptableArchiveVersion(101, 102));

        File tmp = File.createTempFile("aa-sha-", ".apk");
        try {
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                out.write("hello".getBytes(StandardCharsets.UTF_8));
            }
            assertEquals(
                "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
                AnywhereUpdaterHelper.computeFileSha256(tmp)
            );
        } finally {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
        }
    }
}
