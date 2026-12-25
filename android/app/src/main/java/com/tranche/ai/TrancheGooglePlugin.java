package com.tranche.ai;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.util.Base64;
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
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

@CapacitorPlugin(name = "TrancheGoogle")
public class TrancheGooglePlugin extends Plugin {
    private static final String PREFS_NAME = "tranche_google_oauth";
    private static final String DEFAULT_CLIENT_ID = "986140155487-gqbiqjs68o9sdotsr9rc205m8qk5s07j.apps.googleusercontent.com";
    private static final String AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";

    private static String buildRedirectUri(String clientId) {
        String id = clientId != null ? clientId.trim() : DEFAULT_CLIENT_ID;
        if (id.endsWith(".apps.googleusercontent.com")) {
            String prefix = id.substring(0, id.length() - ".apps.googleusercontent.com".length());
            return "com.googleusercontent.apps." + prefix + ":/oauth2redirect";
        }
        return "com.tranche.ai:/oauth2redirect";
    }
    private static final String TOKEN_URL = "https://oauth2.googleapis.com/token";
    private static final String USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";
    private static final String SCOPES =
        "openid email profile " +
        "https://www.googleapis.com/auth/gmail.readonly " +
        "https://www.googleapis.com/auth/calendar.events " +
        "https://www.googleapis.com/auth/drive.readonly";

    private static volatile TrancheGooglePlugin activeInstance = null;
    private static volatile Uri pendingColdStartUri = null;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    @Override
    public void load() {
        super.load();
        activeInstance = this;
        Uri queued = pendingColdStartUri;
        if (queued != null) {
            pendingColdStartUri = null;
            completePkceFromUri(queued);
        }
    }

    public static void handleOAuthRedirect(Uri uri) {
        if (uri == null) return;
        String scheme = uri.getScheme() != null ? uri.getScheme().toLowerCase() : "";
        if (!"com.tranche.ai".equals(scheme) && !scheme.startsWith("com.googleusercontent.apps.")) return;
        TrancheGooglePlugin inst = activeInstance;
        if (inst == null) {
            pendingColdStartUri = uri;
            return;
        }
        inst.completePkceFromUri(uri);
    }

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    private static String enc(String v) throws Exception {
        return URLEncoder.encode(v != null ? v : "", "UTF-8");
    }

    private static String randomUrlSafe(int byteLen) {
        byte[] b = new byte[byteLen];
        new SecureRandom().nextBytes(b);
        return Base64.encodeToString(b, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
    }

    private static String sha256Base64Url(String input) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        byte[] digest = md.digest(input.getBytes(StandardCharsets.US_ASCII));
        return Base64.encodeToString(digest, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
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
            conn.setInstanceFollowRedirects(false);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
            conn.setRequestProperty("Accept", "application/json");
            try (OutputStream os = conn.getOutputStream()) {
                os.write(formBody.getBytes(StandardCharsets.UTF_8));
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

    private static JSONObject httpApi(String method, String urlStr, String accessToken, String jsonBody) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        try {
            conn.setRequestMethod(method);
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(20000);
            conn.setInstanceFollowRedirects(false);
            conn.setRequestProperty("Authorization", "Bearer " + accessToken);
            conn.setRequestProperty("Accept", "application/json");
            if (jsonBody != null && !jsonBody.isEmpty() && !"GET".equals(method)) {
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
        String clientId = p.getString("client_id", "");
        if (clientId.isEmpty()) clientId = DEFAULT_CLIENT_ID;
        long expiresAt = p.getLong("expires_at", 0L);
        if (!access.isEmpty() && System.currentTimeMillis() < expiresAt - 60_000L) {
            return access;
        }
        if (refresh.isEmpty() || clientId.isEmpty()) return "";
        String form = "client_id=" + enc(clientId)
            + "&grant_type=refresh_token"
            + "&refresh_token=" + enc(refresh);
        JSONObject tok = httpPostForm(TOKEN_URL, form);
        String newAccess = tok.optString("access_token", "");
        if (newAccess.isEmpty()) return "";
        long expSec = tok.optLong("expires_in", 3600L);
        p.edit()
            .putString("access_token", newAccess)
            .putLong("expires_at", System.currentTimeMillis() + expSec * 1000L)
            .apply();
        return newAccess;
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        SharedPreferences p = prefs();
        boolean connected = !p.getString("refresh_token", "").isEmpty() || !p.getString("access_token", "").isEmpty();
        String email = p.getString("email", "");
        if ("null".equalsIgnoreCase(email)) email = "";
        JSObject ret = new JSObject();
        ret.put("success", true);
        ret.put("connected", connected);
        ret.put("email", email);
        ret.put("clientId", p.getString("client_id", ""));
        ret.put("lastError", p.getString("last_error", ""));
        call.resolve(ret);
    }

    @PluginMethod
    public void startLogin(PluginCall call) {
        String rawClientId = call.getString("clientId", "");
        String clientId = rawClientId != null ? rawClientId.trim() : "";
        if (clientId.isEmpty()) {
            clientId = prefs().getString("client_id", "").trim();
        }
        if (clientId.isEmpty()) {
            clientId = DEFAULT_CLIENT_ID;
        }
        if (!clientId.matches("^[A-Za-z0-9._\\-]+\\.apps\\.googleusercontent\\.com$")) {
            JSObject err = new JSObject();
            err.put("success", false);
            err.put("error", "Renseignez votre Google OAuth Client ID (se terminant par .apps.googleusercontent.com).");
            call.resolve(err);
            return;
        }
        try {
            String verifier = randomUrlSafe(32);
            String state = randomUrlSafe(16);
            String redirectUri = buildRedirectUri(clientId);
            prefs().edit()
                .putString("client_id", clientId)
                .putString("pending_verifier", verifier)
                .putString("pending_state", state)
                .putString("pending_client_id", clientId)
                .putString("pending_redirect_uri", redirectUri)
                .remove("last_error")
                .apply();

            String challenge = sha256Base64Url(verifier);
            String url = AUTH_URL
                + "?client_id=" + enc(clientId)
                + "&redirect_uri=" + enc(redirectUri)
                + "&response_type=code"
                + "&scope=" + enc(SCOPES)
                + "&access_type=offline"
                + "&prompt=consent"
                + "&code_challenge=" + enc(challenge)
                + "&code_challenge_method=S256"
                + "&state=" + enc(state);

            if (getActivity() != null) {
                getActivity().runOnUiThread(() -> {
                    try {
                        Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                        getActivity().startActivity(i);
                    } catch (Exception ignored) {}
                });
            }
            JSObject ret = new JSObject();
            ret.put("success", true);
            ret.put("started", true);
            call.resolve(ret);
        } catch (Exception e) {
            JSObject err = new JSObject();
            err.put("success", false);
            err.put("error", e.getMessage() != null ? e.getMessage() : "Erreur OAuth Google.");
            call.resolve(err);
        }
    }

    private void completePkceFromUri(Uri uri) {
        final String code = uri.getQueryParameter("code");
        final String state = uri.getQueryParameter("state");
        final String error = uri.getQueryParameter("error");
        if (error != null && !error.isEmpty()) {
            JSObject ev = new JSObject();
            ev.put("connected", false);
            ev.put("error", error);
            notifyListeners("googleAuthResult", ev);
            return;
        }
        SharedPreferences p = prefs();
        final String expectedState = p.getString("pending_state", "");
        final String verifier = p.getString("pending_verifier", "");
        final String clientId = p.getString("pending_client_id", DEFAULT_CLIENT_ID);
        final String redirectUri = p.getString("pending_redirect_uri", buildRedirectUri(clientId));
        p.edit().remove("pending_state").remove("pending_verifier").remove("pending_client_id").remove("pending_redirect_uri").apply();

        if (code == null || code.isEmpty() || state == null || expectedState.isEmpty() || !state.equals(expectedState) || verifier.isEmpty()) {
            p.edit().putString("last_error", "Validation PKCE/state Google echouee.").apply();
            JSObject ev = new JSObject();
            ev.put("connected", false);
            ev.put("error", "Validation PKCE/state Google echouee.");
            notifyListeners("googleAuthResult", ev);
            return;
        }

        executor.execute(() -> {
            try {
                String form = "client_id=" + enc(clientId)
                    + "&code=" + enc(code)
                    + "&code_verifier=" + enc(verifier)
                    + "&grant_type=authorization_code"
                    + "&redirect_uri=" + enc(redirectUri);
                JSONObject tok = httpPostForm(TOKEN_URL, form);
                String accessToken = tok.optString("access_token", "");
                if (accessToken.isEmpty()) {
                    String errDesc = tok.optString("error_description", tok.optString("error", "Echec echange jeton Google."));
                    prefs().edit().putString("last_error", errDesc).apply();
                    JSObject ev = new JSObject();
                    ev.put("connected", false);
                    ev.put("error", errDesc);
                    notifyListeners("googleAuthResult", ev);
                    return;
                }
                String refreshToken = tok.optString("refresh_token", prefs().getString("refresh_token", ""));
                long expSec = tok.optLong("expires_in", 3600L);
                String email = "";
                try {
                    JSONObject ui = httpApi("GET", USERINFO_URL, accessToken, null);
                    if (ui.optBoolean("ok", false)) {
                        JSONObject j = new JSONObject(ui.optString("raw", "{}"));
                        email = j.isNull("email") ? "" : j.optString("email", "");
                        if ("null".equalsIgnoreCase(email)) email = "";
                    }
                } catch (Exception ignored) {}

                prefs().edit()
                    .putString("client_id", clientId)
                    .putString("access_token", accessToken)
                    .putString("refresh_token", refreshToken)
                    .putLong("expires_at", System.currentTimeMillis() + expSec * 1000L)
                    .putString("email", email)
                    .apply();

                JSObject ev = new JSObject();
                ev.put("connected", true);
                ev.put("email", email);
                notifyListeners("googleAuthResult", ev);
            } catch (Exception e) {
                JSObject ev = new JSObject();
                ev.put("connected", false);
                ev.put("error", e.getMessage() != null ? e.getMessage() : "Erreur reseau Google.");
                notifyListeners("googleAuthResult", ev);
            }
        });
    }

    @PluginMethod
    public void disconnect(PluginCall call) {
        String savedClientId = prefs().getString("client_id", "");
        prefs().edit().clear().putString("client_id", savedClientId).apply();
        JSObject ret = new JSObject();
        ret.put("success", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void googleRequest(PluginCall call) {
        final String rawMethod = call.getString("method", "GET");
        final String method = rawMethod != null ? rawMethod.trim().toUpperCase() : "GET";
        if (!("GET".equals(method) || "POST".equals(method) || "DELETE".equals(method))) {
            call.reject("Methode HTTP Google interdite.");
            return;
        }
        final String service = call.getString("service", "");
        final String path = call.getString("path", "");
        final String body = call.getString("body", "");
        if (path == null
            || path.contains("..")
            || path.contains("\\")
            || path.contains("\r")
            || path.contains("\n")
            || path.contains("@")) {
            call.reject("Chemin Google interdit.");
            return;
        }

        final String baseUrl;
        if ("gmail".equals(service) && path.matches("^/users/me/messages([/?].*)?$")) {
            baseUrl = "https://gmail.googleapis.com/gmail/v1";
        } else if ("calendar".equals(service) && path.matches("^/calendars/primary/events([/?].*)?$")) {
            baseUrl = "https://www.googleapis.com/calendar/v3";
        } else if ("drive".equals(service) && path.matches("^/files([/?].*)?$")) {
            baseUrl = "https://www.googleapis.com/drive/v3";
        } else {
            call.reject("Service ou chemin Google non autorise.");
            return;
        }

        executor.execute(() -> {
            try {
                String token = getValidAccessToken();
                if (token.isEmpty()) {
                    call.reject("Compte Google non connecte.");
                    return;
                }
                JSONObject res = httpApi(method, baseUrl + path, token, body);
                JSObject ret = new JSObject();
                ret.put("ok", res.optBoolean("ok", false));
                ret.put("status", res.optInt("status", 0));
                ret.put("raw", res.optString("raw", ""));
                call.resolve(ret);
            } catch (Exception e) {
                call.reject(e.getMessage() != null ? e.getMessage() : "Erreur API Google.");
            }
        });
    }
}
