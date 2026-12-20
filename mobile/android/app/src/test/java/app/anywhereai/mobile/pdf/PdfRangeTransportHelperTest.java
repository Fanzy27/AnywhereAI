package app.anywhereai.mobile.pdf;

import org.junit.Test;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.*;

/**
 * Pure JVM JUnit tests for Android `PdfRangeTransportHelper` (`Accept-Ranges`, `206 Partial Content`,
 * `416`, redirect blocking, and bounded chunked streaming without full-file buffering).
 */
public class PdfRangeTransportHelperTest {

    @Test
    public void probeAndReadRangeStream206PartialContent() throws Exception {
        final byte[] fakePdf = new byte[4096];
        for (int i = 0; i < fakePdf.length; i++) fakePdf[i] = (byte) (i & 0xff);
        fakePdf[0] = '%'; fakePdf[1] = 'P'; fakePdf[2] = 'D'; fakePdf[3] = 'F';

        AtomicInteger reqCount = new AtomicInteger(0);
        AtomicReference<String> seenRangeHeader = new AtomicReference<>();
        AtomicReference<String> seenAuthHeader = new AtomicReference<>();

        try (ServerSocket server = new ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))) {
            int port = server.getLocalPort();
            Thread t = new Thread(() -> {
                for (int i = 0; i < 3; i++) {
                    try (Socket sock = server.accept()) {
                        reqCount.incrementAndGet();
                        BufferedReader in = new BufferedReader(new InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8));
                        String reqLine = in.readLine();
                        String line;
                        String rangeHdr = null;
                        String authHdr = null;
                        while ((line = in.readLine()) != null && !line.isEmpty()) {
                            if (line.toLowerCase().startsWith("range:")) rangeHdr = line.substring(6).trim();
                            if (line.toLowerCase().startsWith("authorization:")) authHdr = line.substring(14).trim();
                        }
                        if (authHdr != null) seenAuthHeader.set(authHdr);
                        OutputStream out = sock.getOutputStream();
                        if (reqLine != null && reqLine.startsWith("HEAD ")) {
                            String hdr = "HTTP/1.1 200 OK\r\n"
                                    + "Content-Type: application/pdf\r\n"
                                    + "Content-Length: " + fakePdf.length + "\r\n"
                                    + "Accept-Ranges: bytes\r\n"
                                    + "ETag: \"pdf-sha\"\r\n"
                                    + "Connection: close\r\n\r\n";
                            out.write(hdr.getBytes(StandardCharsets.UTF_8));
                        } else if (rangeHdr != null && rangeHdr.startsWith("bytes=")) {
                            seenRangeHeader.set(rangeHdr);
                            String[] bounds = rangeHdr.substring(6).split("-");
                            int s = Integer.parseInt(bounds[0]);
                            int e = Integer.parseInt(bounds[1]);
                            if (s >= fakePdf.length) {
                                String hdr = "HTTP/1.1 416 Range Not Satisfiable\r\n"
                                        + "Content-Range: bytes */" + fakePdf.length + "\r\n"
                                        + "Content-Length: 0\r\nConnection: close\r\n\r\n";
                                out.write(hdr.getBytes(StandardCharsets.UTF_8));
                            } else {
                                int actualEnd = Math.min(e, fakePdf.length - 1);
                                byte[] slice = Arrays.copyOfRange(fakePdf, s, actualEnd + 1);
                                ByteArrayOutputStream resp = new ByteArrayOutputStream();
                                String hdr = "HTTP/1.1 206 Partial Content\r\n"
                                        + "Content-Type: application/pdf\r\n"
                                        + "Accept-Ranges: bytes\r\n"
                                        + "Content-Range: bytes " + s + "-" + actualEnd + "/" + fakePdf.length + "\r\n"
                                        + "Content-Length: " + slice.length + "\r\n"
                                        + "Connection: close\r\n\r\n";
                                resp.write(hdr.getBytes(StandardCharsets.UTF_8));
                                resp.write(slice);
                                out.write(resp.toByteArray());
                            }
                        }
                        out.flush();
                    } catch (Exception ignored) {
                        break;
                    }
                }
            });
            t.setDaemon(true);
            t.start();

            String url = "http://127.0.0.1:" + port + "/api/v1/plugins/community.literature/blobs/blob_1";

            // 1. HEAD probe
            PdfRangeTransportHelper.ProbeResult probe = PdfRangeTransportHelper.probe(url, "tok_pdf", "ses_1", 3000);
            assertTrue(probe.ok);
            assertEquals(200, probe.status);
            assertEquals(4096L, probe.totalBytes);
            assertTrue(probe.acceptRanges);
            assertEquals("Bearer tok_pdf", seenAuthHeader.get());

            // 2. 206 Partial Content slice
            PdfRangeTransportHelper.RangeChunkResult chunk = PdfRangeTransportHelper.readRange(url, "tok_pdf", "ses_1", 0, 511, 3000);
            assertTrue(chunk.ok);
            assertEquals(206, chunk.status);
            assertEquals("bytes=0-511", seenRangeHeader.get());
            assertEquals(0L, chunk.start);
            assertEquals(511L, chunk.end);
            assertEquals(4096L, chunk.totalBytes);
            assertEquals(512, chunk.data.length);
            assertEquals('%', chunk.data[0]);
            assertEquals('P', chunk.data[1]);
            assertEquals('D', chunk.data[2]);
            assertEquals('F', chunk.data[3]);

            // 3. Out-of-bounds 416
            PdfRangeTransportHelper.RangeChunkResult oob = PdfRangeTransportHelper.readRange(url, "tok_pdf", "ses_1", 9000, 9511, 3000);
            assertFalse(oob.ok);
            assertEquals(416, oob.status);
            assertEquals("E_RANGE_UNSATISFIABLE", oob.errorCode);
        }
    }

    @Test
    public void rejectsRedirectsAndUnsafeUrlsAndOversizedChunks() throws Exception {
        assertFalse(PdfRangeTransportHelper.isSafeHttpUrl("file:///etc/passwd"));
        assertFalse(PdfRangeTransportHelper.isSafeHttpUrl("https://user:pass@hub.example.com/blob"));
        // Review Finding D2-P0-5: Enforce Hub origin & allowlisted Hub binary path confinement
        assertTrue(PdfRangeTransportHelper.isAllowedHubPdfRangeUrl(
                "https://hub.example.com/api/v1/plugins/community.literature/blobs/blob_1",
                "https://hub.example.com"
        ));
        assertFalse(PdfRangeTransportHelper.isAllowedHubPdfRangeUrl(
                "https://attacker.example.com/api/v1/plugins/community.literature/blobs/blob_1",
                "https://hub.example.com"
        ));
        assertFalse(PdfRangeTransportHelper.isAllowedHubPdfRangeUrl(
                "https://hub.example.com/api/v1/sessions",
                "https://hub.example.com"
        ));
        assertFalse(PdfRangeTransportHelper.isAllowedHubPdfRangeUrl(
                "https://hub.example.com/api/v1/plugins/community.literature/blobs/../../sessions",
                "https://hub.example.com"
        ));

        // Review Finding D2-P1-3: Guard Long.MAX_VALUE overflow & CRLF header injection
        PdfRangeTransportHelper.RangeChunkResult overflow = PdfRangeTransportHelper.readRange(
                "https://hub.example.com/blob", "tok", null, 0L, Long.MAX_VALUE, 1000
        );
        assertFalse(overflow.ok);
        assertEquals("E_VALIDATION", overflow.errorCode);

        PdfRangeTransportHelper.RangeChunkResult crlf = PdfRangeTransportHelper.readRange(
                "https://hub.example.com/blob", "tok\r\nX-Injected: 1", null, 0L, 64L, 1000
        );
        assertFalse(crlf.ok);
        assertEquals("E_VALIDATION", crlf.errorCode);

        PdfRangeTransportHelper.RangeChunkResult tooBig = PdfRangeTransportHelper.readRange(
                "https://hub.example.com/blob", "tok", null, 0, PdfRangeTransportHelper.MAX_CHUNK_BYTES + 100L, 1000
        );
        assertFalse(tooBig.ok);
        assertEquals("E_VALIDATION", tooBig.errorCode);

        try (ServerSocket server = new ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))) {
            int port = server.getLocalPort();
            Thread t = new Thread(() -> {
                try (Socket sock = server.accept()) {
                    BufferedReader in = new BufferedReader(new InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8));
                    String line;
                    while ((line = in.readLine()) != null && !line.isEmpty()) {
                        // Drain request headers before replying to avoid ECONNRESET flakes
                    }
                    OutputStream out = sock.getOutputStream();
                    String resp = "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:" + port + "/evil\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                    out.write(resp.getBytes(StandardCharsets.UTF_8));
                    out.flush();
                } catch (Exception ignored) {}
            });
            t.setDaemon(true);
            t.start();

            PdfRangeTransportHelper.RangeChunkResult redir = PdfRangeTransportHelper.readRange(
                    "http://127.0.0.1:" + port + "/blob", "tok_secret", null, 0, 127, 3000
            );
            assertFalse(redir.ok);
            assertEquals("E_REDIRECT_BLOCKED", redir.errorCode);
        }
    }
}
