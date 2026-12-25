package com.tranche.ai;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(name = "TrancheMcp")
public class TrancheMcpPlugin extends Plugin {
    private static final String NOTION_BASE = "https://api.notion.com/v1";
    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    private static String readAll(InputStream is, int maxChars) throws Exception {
        if (is == null) return "";
        StringBuilder sb = new StringBuilder();
        try (BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
            char[] buf = new char[4096];
            int n;
            while ((n = br.read(buf)) > 0 && sb.length() < maxChars) {
                sb.append(buf, 0, Math.min(n, maxChars - sb.length()));
            }
        }
        return sb.toString();
    }

    private static boolean isPublicHttpsUrl(String rawUrl) {
        try {
            URL u = new URL(rawUrl);
            if (!"https".equalsIgnoreCase(u.getProtocol())) return false;
            String host = u.getHost();
            if (host == null || host.isEmpty()) return false;
            String lower = host.toLowerCase();
            if ("localhost".equals(lower) || lower.endsWith(".local") || lower.endsWith(".internal") || lower.endsWith(".localhost")) {
                return false;
            }
            InetAddress[] addrs = InetAddress.getAllByName(host);
            if (addrs == null || addrs.length == 0) return false;
            for (InetAddress addr : addrs) {
                if (addr.isAnyLocalAddress()
                    || addr.isLoopbackAddress()
                    || addr.isLinkLocalAddress()
                    || addr.isSiteLocalAddress()
                    || addr.isMulticastAddress()) {
                    return false;
                }
                byte[] b = addr.getAddress();
                if (b.length == 4) {
                    int b0 = b[0] & 0xFF;
                    int b1 = b[1] & 0xFF;
                    // Block 100.64.0.0/10 (CGNAT) and 0.0.0.0/8
                    if (b0 == 0 || (b0 == 100 && b1 >= 64 && b1 <= 127)) return false;
                }
            }
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    @PluginMethod
    public void notionRequest(PluginCall call) {
        final String rawMethod = call.getString("method", "POST");
        final String method = rawMethod != null ? rawMethod.trim().toUpperCase() : "POST";
        if (!("GET".equals(method) || "POST".equals(method) || "PATCH".equals(method))) {
            call.reject("Methode HTTP Notion interdite.");
            return;
        }
        final String path = call.getString("path", "");
        final String apiKey = call.getString("apiKey", "");
        final String body = call.getString("body", "");
        if (apiKey == null || apiKey.trim().isEmpty()) {
            call.reject("Cle API Notion manquante.");
            return;
        }
        if (path == null
            || path.contains("..")
            || path.contains("\\")
            || path.contains("\r")
            || path.contains("\n")
            || path.contains("@")
            || !path.matches("^/(search|pages|blocks|databases)([/?].*)?$")) {
            call.reject("Chemin Notion interdit.");
            return;
        }
        final String cleanKey = apiKey.replaceAll("[\\s\"'\\u200B-\\u200D\\uFEFF]", "");
        executor.execute(() -> {
            HttpURLConnection conn = null;
            try {
                conn = (HttpURLConnection) new URL(NOTION_BASE + path).openConnection();
                conn.setRequestMethod(method);
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(20000);
                conn.setInstanceFollowRedirects(false);
                conn.setRequestProperty("Authorization", "Bearer " + cleanKey);
                conn.setRequestProperty("Notion-Version", "2022-06-28");
                conn.setRequestProperty("Accept", "application/json");
                if (body != null && !body.isEmpty() && !"GET".equals(method)) {
                    conn.setDoOutput(true);
                    conn.setRequestProperty("Content-Type", "application/json");
                    try (OutputStream os = conn.getOutputStream()) {
                        os.write(body.getBytes(StandardCharsets.UTF_8));
                    }
                }
                int code = conn.getResponseCode();
                String raw = readAll(code >= 200 && code < 400 ? conn.getInputStream() : conn.getErrorStream(), 65536);
                JSObject ret = new JSObject();
                ret.put("ok", code >= 200 && code < 300);
                ret.put("status", code);
                ret.put("raw", raw);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject(e.getMessage() != null ? e.getMessage() : "Erreur reseau Notion.");
            } finally {
                if (conn != null) conn.disconnect();
            }
        });
    }

    @PluginMethod
    public void mcpHttpCall(PluginCall call) {
        final String urlStr = call.getString("url", "");
        final String payload = call.getString("payload", "");
        final String sessionId = call.getString("sessionId", "");
        final String authHeader = call.getString("authHeader", "");
        if (urlStr == null || urlStr.trim().isEmpty()) {
            call.reject("URL MCP manquante.");
            return;
        }
        final String cleanUrl = urlStr.trim();
        executor.execute(() -> {
            HttpURLConnection conn = null;
            try {
                if (!isPublicHttpsUrl(cleanUrl)) {
                    call.reject("URL MCP refusee (HTTPS public requis).");
                    return;
                }
                conn = (HttpURLConnection) new URL(cleanUrl).openConnection();
                conn.setRequestMethod("POST");
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(25000);
                conn.setInstanceFollowRedirects(false);
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json");
                conn.setRequestProperty("Accept", "application/json, text/event-stream");
                if (sessionId != null && !sessionId.isEmpty()) {
                    conn.setRequestProperty("Mcp-Session-Id", sessionId.replaceAll("[\\r\\n]", ""));
                }
                if (authHeader != null && !authHeader.isEmpty()) {
                    conn.setRequestProperty("Authorization", authHeader.replaceAll("[\\r\\n]", ""));
                }
                try (OutputStream os = conn.getOutputStream()) {
                    os.write((payload != null ? payload : "{}").getBytes(StandardCharsets.UTF_8));
                }
                int code = conn.getResponseCode();
                String raw = readAll(code >= 200 && code < 400 ? conn.getInputStream() : conn.getErrorStream(), 65536);
                String respSession = conn.getHeaderField("Mcp-Session-Id");
                JSObject ret = new JSObject();
                ret.put("ok", code >= 200 && code < 300);
                ret.put("status", code);
                ret.put("raw", raw);
                if (respSession != null) ret.put("sessionId", respSession);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject(e.getMessage() != null ? e.getMessage() : "Erreur reseau MCP.");
            } finally {
                if (conn != null) conn.disconnect();
            }
        });
    }
}
