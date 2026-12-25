package com.tranche.ai;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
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
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

@CapacitorPlugin(name = "TrancheOutlook")
public class TrancheOutlookPlugin extends Plugin {
    private static final String PREFS_NAME = "tranche_outlook_oauth";
    private static final String DEFAULT_CLIENT_ID = "6bd560b8-2c7b-40bd-9419-873a06e2eb51";
    private static final String SCOPES = "offline_access User.Read Mail.Read Mail.Send Calendars.ReadWrite";
    private static final String DEVICE_CODE_URL = "https://login.microsoftonline.com/common/oauth2/v2.0/devicecode";
    private static final String TOKEN_URL = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
    private static final String GRAPH_BASE = "https://graph.microsoft.com/v1.0";

    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    private static String enc(String v) throws Exception {
        return URLEncoder.encode(v != null ? v : "", "UTF-8");
    }

    private static String readAll(InputStream is) throws Exception {
        if (is == null) return "";
        StringBuilder sb = new StringBuilder();
        try (BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
            String line;
            while ((line = br.readLine()) != null) sb.append(line);
        }
        return sb.toString();
    }

    private static JSONObject httpPostForm(String urlStr, String formBody) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        try {
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(20000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
            conn.setRequestProperty("Accept", "application/json");
            byte[] bytes = formBody.getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(bytes);
            }
            int code = conn.getResponseCode();
            String raw = readAll(code >= 200 && code < 400 ? conn.getInputStream() : conn.getErrorStream());
            JSONObject obj = raw.isEmpty() ? new JSONObject() : new JSONObject(raw);
            obj.put("_httpStatus", code);
            return obj;
        } finally {
            conn.disconnect();
        }
    }

    private static JSONObject httpGraph(String method, String urlStr, String accessToken, String jsonBody) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        try {
            conn.setRequestMethod(method);
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(20000);
            conn.setRequestProperty("Authorization", "Bearer " + accessToken);
            conn.setRequestProperty("Accept", "application/json");
            if (jsonBody != null && !jsonBody.isEmpty()) {
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json");
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(jsonBody.getBytes(StandardCharsets.UTF_8));
                }
            }
            int code = conn.getResponseCode();
            String raw = readAll(code >= 200 && code < 400 ? conn.getInputStream() : conn.getErrorStream());
            JSONObject out = new JSONObject();
            out.put("status", code);
            out.put("ok", code >= 200 && code < 300);
            out.put("raw", raw);
            return out;
        } finally {
            conn.disconnect();
        }
    }

    private String getValidAccessToken() throws Exception {
        SharedPreferences p = prefs();
        String access = p.getString("access_token", "");
        String refresh = p.getString("refresh_token", "");
        long expiresAt = p.getLong("expires_at", 0L);
        if (!access.isEmpty() && System.currentTimeMillis() < expiresAt - 60_000L) {
            return access;
        }
        if (refresh.isEmpty()) return "";
        String form = "client_id=" + enc(DEFAULT_CLIENT_ID)
            + "&grant_type=refresh_token"
            + "&refresh_token=" + enc(refresh)
            + "&scope=" + enc(SCOPES);
        JSONObject tok = httpPostForm(TOKEN_URL, form);
        String newAccess = tok.optString("access_token", "");
        if (newAccess.isEmpty()) return "";
        String newRefresh = tok.optString("refresh_token", refresh);
        long expSec = tok.optLong("expires_in", 3600L);
        p.edit()
            .putString("access_token", newAccess)
            .putString("refresh_token", newRefresh)
            .putLong("expires_at", System.currentTimeMillis() + expSec * 1000L)
            .apply();
        return newAccess;
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        SharedPreferences p = prefs();
        boolean connected = !p.getString("refresh_token", "").isEmpty() || !p.getString("access_token", "").isEmpty();
        String savedEmail = p.getString("email", "");
        if ("null".equalsIgnoreCase(savedEmail)) savedEmail = "";
        JSObject ret = new JSObject();
        ret.put("success", true);
        ret.put("connected", connected);
        ret.put("email", savedEmail);
        ret.put("configured", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void startDeviceLogin(PluginCall call) {
        executor.execute(() -> {
            try {
                String form = "client_id=" + enc(DEFAULT_CLIENT_ID) + "&scope=" + enc(SCOPES);
                JSONObject data = httpPostForm(DEVICE_CODE_URL, form);
                int status = data.optInt("_httpStatus", 0);
                String deviceCode = data.optString("device_code", "");
                String userCode = data.optString("user_code", "");
                String verifyUri = data.optString("verification_uri", "https://microsoft.com/devicelogin");
                if (status < 200 || status >= 300 || deviceCode.isEmpty() || userCode.isEmpty()) {
                    JSObject err = new JSObject();
                    err.put("success", false);
                    err.put("error", data.optString("error_description", "Echec initialisation Microsoft."));
                    call.resolve(err);
                    return;
                }

                // Copie le code dans le presse-papiers et ouvre la page Microsoft
                if (getActivity() != null) {
                    getActivity().runOnUiThread(() -> {
                        try {
                            ClipboardManager cm = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
                            if (cm != null) {
                                cm.setPrimaryClip(ClipData.newPlainText("Code Microsoft", userCode));
                            }
                            if (verifyUri.matches("^https://(www\\.)?(microsoft\\.com|login\\.microsoftonline\\.com)/.*$")) {
                                Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(verifyUri));
                                getActivity().startActivity(i);
                            }
                        } catch (Exception ignored) {}
                    });
                }

                JSObject ret = new JSObject();
                ret.put("success", true);
                ret.put("deviceCode", deviceCode);
                ret.put("userCode", userCode);
                ret.put("verificationUri", verifyUri);
                ret.put("interval", data.optInt("interval", 5));
                call.resolve(ret);
            } catch (Exception e) {
                JSObject err = new JSObject();
                err.put("success", false);
                err.put("error", e.getMessage() != null ? e.getMessage() : "Erreur reseau Microsoft.");
                call.resolve(err);
            }
        });
    }

    @PluginMethod
    public void pollDeviceLogin(PluginCall call) {
        final String deviceCode = call.getString("deviceCode", "");
        if (deviceCode == null || deviceCode.trim().isEmpty()) {
            JSObject err = new JSObject();
            err.put("success", false);
            err.put("error", "deviceCode manquant");
            call.resolve(err);
            return;
        }
        executor.execute(() -> {
            try {
                String form = "grant_type=" + enc("urn:ietf:params:oauth:grant-type:device_code")
                    + "&client_id=" + enc(DEFAULT_CLIENT_ID)
                    + "&device_code=" + enc(deviceCode.trim());
                JSONObject data = httpPostForm(TOKEN_URL, form);
                String errCode = data.optString("error", "");
                if ("authorization_pending".equals(errCode) || "slow_down".equals(errCode)) {
                    JSObject pend = new JSObject();
                    pend.put("success", true);
                    pend.put("pending", true);
                    call.resolve(pend);
                    return;
                }
                String accessToken = data.optString("access_token", "");
                if (accessToken.isEmpty()) {
                    JSObject err = new JSObject();
                    err.put("success", false);
                    err.put("pending", false);
                    err.put("error", data.optString("error_description", errCode.isEmpty() ? "Echec connexion Microsoft." : errCode));
                    call.resolve(err);
                    return;
                }

                String refreshToken = data.optString("refresh_token", "");
                long expSec = data.optLong("expires_in", 3600L);
                String email = "";
                try {
                    JSONObject me = httpGraph("GET", GRAPH_BASE + "/me?$select=mail,userPrincipalName,displayName", accessToken, null);
                    if (me.optBoolean("ok", false)) {
                        JSONObject meJson = new JSONObject(me.optString("raw", "{}"));
                        email = meJson.isNull("mail") ? "" : meJson.optString("mail", "");
                        if (email.isEmpty() || "null".equalsIgnoreCase(email)) {
                            email = meJson.isNull("userPrincipalName") ? "" : meJson.optString("userPrincipalName", "");
                        }
                        if (email.isEmpty() || "null".equalsIgnoreCase(email)) {
                            email = meJson.isNull("displayName") ? "" : meJson.optString("displayName", "");
                        }
                        if ("null".equalsIgnoreCase(email)) email = "";
                    }
                } catch (Exception ignored) {}

                prefs().edit()
                    .putString("access_token", accessToken)
                    .putString("refresh_token", refreshToken)
                    .putLong("expires_at", System.currentTimeMillis() + expSec * 1000L)
                    .putString("email", email)
                    .apply();

                JSObject ret = new JSObject();
                ret.put("success", true);
                ret.put("pending", false);
                ret.put("connected", true);
                ret.put("email", email);
                call.resolve(ret);
            } catch (Exception e) {
                JSObject err = new JSObject();
                err.put("success", false);
                err.put("pending", false);
                err.put("error", e.getMessage() != null ? e.getMessage() : "Erreur poll Microsoft.");
                call.resolve(err);
            }
        });
    }

    @PluginMethod
    public void disconnect(PluginCall call) {
        prefs().edit().clear().apply();
        JSObject ret = new JSObject();
        ret.put("success", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void graphRequest(PluginCall call) {
        final String rawMethod = call.getString("method", "GET");
        final String method = rawMethod != null ? rawMethod.trim().toUpperCase() : "GET";
        if (!("GET".equals(method) || "POST".equals(method) || "DELETE".equals(method) || "PATCH".equals(method))) {
            call.reject("Methode HTTP interdite.");
            return;
        }
        final String path = call.getString("path", "");
        final String body = call.getString("body", "");
        if (path == null
            || path.contains("..")
            || path.contains("\\")
            || path.contains("\r")
            || path.contains("\n")
            || path.contains("@")
            || !path.matches("^/me/(events|calendarView|mailFolders|sendMail)([/?].*)?$")) {
            call.reject("Chemin Graph interdit.");
            return;
        }
        executor.execute(() -> {
            try {
                String token = getValidAccessToken();
                if (token.isEmpty()) {
                    call.reject("Microsoft Outlook non connecte.");
                    return;
                }
                JSONObject res = httpGraph(method, GRAPH_BASE + path, token, body);
                JSObject ret = new JSObject();
                ret.put("ok", res.optBoolean("ok", false));
                ret.put("status", res.optInt("status", 0));
                ret.put("raw", res.optString("raw", ""));
                call.resolve(ret);
            } catch (Exception e) {
                call.reject(e.getMessage() != null ? e.getMessage() : "Erreur Microsoft Graph.");
            }
        });
    }
}
