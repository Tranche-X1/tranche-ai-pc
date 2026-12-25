package com.tranche.ai;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.app.ActivityCompat;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

@CapacitorPlugin(name = "TrancheLocalLlm")
public class TrancheLocalLlmPlugin extends Plugin {
    private static final class ModelSpec {
        final String id;
        final String filename;
        final String displayName;
        final String url;
        final long expectedBytes;
        final String sha256;

        ModelSpec(String id, String filename, String displayName, String url, long expectedBytes, String sha256) {
            this.id = id;
            this.filename = filename;
            this.displayName = displayName;
            this.url = url;
            this.expectedBytes = expectedBytes;
            this.sha256 = sha256;
        }
    }

    private static final ModelSpec MODEL_QWEN_1_5B = new ModelSpec(
        "qwen-1.5b",
        "Qwen2.5-1.5B-Instruct_multi-prefill-seq_q8_ekv4096.litertlm",
        "Qwen2.5-1.5B-Instruct (1.6 Go)",
        "https://huggingface.co/litert-community/Qwen2.5-1.5B-Instruct/resolve/main/Qwen2.5-1.5B-Instruct_multi-prefill-seq_q8_ekv4096.litertlm",
        1597922856L,
        "c4a9b7289365ab80fe599b844b77ad253eb3c53fb0e5d963d699146a6f01255e"
    );

    private static final ModelSpec MODEL_NEMOTRON_E4B = new ModelSpec(
        "nemotron-e4b",
        "NVIDIA-Nemotron-3.5-Bolt-E4B_int4.litertlm",
        "NVIDIA Nemotron 3.5 Bolt E4B (4.4 Go)",
        "https://huggingface.co/litert-community/NVIDIA-Nemotron-3.5-Bolt-E4B/resolve/main/NVIDIA-Nemotron-3.5-Bolt-E4B_int4.litertlm",
        4404805632L,
        "aaa6f232d03ead39a799296b31b68f6f281a5ed443e692cc5bc5228af817a2c8"
    );

    private static ModelSpec resolveSpec(String modelId) {
        if ("nemotron-e4b".equals(modelId)) return MODEL_NEMOTRON_E4B;
        return MODEL_QWEN_1_5B;
    }

    private final ExecutorService inferExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService downloadExecutor = Executors.newSingleThreadExecutor();
    private final AtomicBoolean downloading = new AtomicBoolean(false);
    private final AtomicBoolean cancelRequested = new AtomicBoolean(false);
    private volatile String activeDownloadId = "";
    private volatile long lastDownloadedBytes = 0;

    private File getModelsDir() {
        File dir = new File(getContext().getFilesDir(), "models");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    private File getModelFile(ModelSpec spec) {
        return new File(getModelsDir(), spec.filename);
    }

    private File getTempModelFile(ModelSpec spec) {
        return new File(getModelsDir(), spec.filename + ".part");
    }

    private boolean isModelReady(ModelSpec spec) {
        File f = getModelFile(spec);
        long tolerance = Math.max(20_000_000L, spec.expectedBytes / 50L);
        return f.exists() && f.length() > (spec.expectedBytes - tolerance);
    }

    private void emitProgress(ModelSpec spec, String status, long downloaded, long total, String errorMsg) {
        long denom = total > 0 ? total : spec.expectedBytes;
        int pct = denom > 0 ? (int) Math.min(100, (downloaded * 100L) / denom) : 0;
        lastDownloadedBytes = downloaded;
        JSObject data = new JSObject();
        data.put("modelId", spec.id);
        data.put("status", status);
        data.put("percent", pct);
        data.put("downloadedMb", Math.round(downloaded / (1024.0 * 1024.0)));
        data.put("totalMb", Math.round(denom / (1024.0 * 1024.0)));
        if (errorMsg != null) data.put("error", errorMsg);
        notifyListeners("localModelProgress", data);
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        ModelSpec spec = resolveSpec(call.getString("modelId", "qwen-1.5b"));
        boolean ready = isModelReady(spec);
        boolean isThisDownloading = downloading.get() && spec.id.equals(activeDownloadId);
        long partial = getTempModelFile(spec).exists() ? getTempModelFile(spec).length() : 0L;
        long currentBytes = ready ? getModelFile(spec).length() : (isThisDownloading ? lastDownloadedBytes : partial);

        JSObject ret = new JSObject();
        ret.put("modelId", spec.id);
        ret.put("ready", ready);
        ret.put("downloading", isThisDownloading);
        ret.put("anyDownloading", downloading.get());
        ret.put("progress", ready ? 100 : (int) Math.min(99, (currentBytes * 100L) / spec.expectedBytes));
        ret.put("downloadedMb", Math.round(currentBytes / (1024.0 * 1024.0)));
        ret.put("totalMb", Math.round(spec.expectedBytes / (1024.0 * 1024.0)));
        ret.put("modelName", spec.displayName);
        call.resolve(ret);
    }

    @PluginMethod
    public void downloadModel(PluginCall call) {
        final ModelSpec spec = resolveSpec(call.getString("modelId", "qwen-1.5b"));
        if (isModelReady(spec)) {
            JSObject ret = new JSObject();
            ret.put("started", false);
            ret.put("ready", true);
            call.resolve(ret);
            return;
        }
        if (!downloading.compareAndSet(false, true)) {
            JSObject ret = new JSObject();
            ret.put("started", false);
            ret.put("downloading", true);
            call.resolve(ret);
            return;
        }
        activeDownloadId = spec.id;
        cancelRequested.set(false);
        JSObject ret = new JSObject();
        ret.put("started", true);
        call.resolve(ret);

        downloadExecutor.execute(() -> {
            HttpURLConnection conn = null;
            try {
                File tmp = getTempModelFile(spec);
                long existing = tmp.exists() ? tmp.length() : 0L;
                if (existing > spec.expectedBytes) {
                    tmp.delete();
                    existing = 0L;
                }

                String currentUrl = spec.url;
                int redirects = 0;
                while (redirects < 6) {
                    URL url = new URL(currentUrl);
                    conn = (HttpURLConnection) url.openConnection();
                    conn.setConnectTimeout(20000);
                    conn.setReadTimeout(30000);
                    conn.setInstanceFollowRedirects(false);
                    conn.setRequestProperty("User-Agent", "TrancheAI-Android/1.1.1");
                    if (existing > 0) {
                        conn.setRequestProperty("Range", "bytes=" + existing + "-");
                    }
                    int code = conn.getResponseCode();
                    if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                        String loc = conn.getHeaderField("Location");
                        conn.disconnect();
                        if (loc == null || !loc.startsWith("https://")) {
                            throw new IllegalStateException("Redirection non securisee refusee.");
                        }
                        currentUrl = loc;
                        redirects++;
                        continue;
                    }
                    break;
                }

                int status = conn.getResponseCode();
                boolean append = (status == 206 && existing > 0);
                if (status != 200 && status != 206) {
                    throw new IllegalStateException("Telechargement refuse (HTTP " + status + ").");
                }
                if (!append && existing > 0) {
                    existing = 0L;
                }

                long contentLen = conn.getContentLengthLong();
                long total = contentLen > 0 ? (append ? existing + contentLen : contentLen) : spec.expectedBytes;
                emitProgress(spec, "downloading", existing, total, null);

                long downloaded = existing;
                long lastEmitMs = System.currentTimeMillis();
                try (InputStream in = conn.getInputStream();
                     FileOutputStream out = new FileOutputStream(tmp, append)) {
                    byte[] buf = new byte[256 * 1024];
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        if (cancelRequested.get()) {
                            emitProgress(spec, "cancelled", downloaded, total, null);
                            return;
                        }
                        out.write(buf, 0, n);
                        downloaded += n;
                        long now = System.currentTimeMillis();
                        if (now - lastEmitMs >= 500) {
                            lastEmitMs = now;
                            emitProgress(spec, "downloading", downloaded, total, null);
                        }
                    }
                    out.flush();
                }

                if (!verifySha256(tmp, spec.sha256)) {
                    tmp.delete();
                    throw new IllegalStateException("Integrite SHA-256 invalide. Reessayez le telechargement.");
                }
                File target = getModelFile(spec);
                if (target.exists()) target.delete();
                if (!tmp.renameTo(target)) {
                    throw new IllegalStateException("Impossible de finaliser le fichier modele.");
                }
                emitProgress(spec, "ready", downloaded, total, null);
            } catch (Exception e) {
                emitProgress(spec, "error", lastDownloadedBytes, spec.expectedBytes,
                    e.getMessage() != null ? e.getMessage() : "Erreur telechargement modele.");
            } finally {
                if (conn != null) conn.disconnect();
                activeDownloadId = "";
                downloading.set(false);
            }
        });
    }

    private static boolean verifySha256(File file, String expectedHex) throws Exception {
        if (expectedHex == null || expectedHex.isEmpty()) return true;
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        byte[] buf = new byte[512 * 1024];
        try (FileInputStream fis = new FileInputStream(file)) {
            int n;
            while ((n = fis.read(buf)) > 0) {
                md.update(buf, 0, n);
            }
        }
        byte[] digest = md.digest();
        StringBuilder sb = new StringBuilder(digest.length * 2);
        for (byte b : digest) {
            sb.append(String.format("%02x", b));
        }
        return expectedHex.equalsIgnoreCase(sb.toString());
    }

    @PluginMethod
    public void cancelDownload(PluginCall call) {
        cancelRequested.set(true);
        JSObject ret = new JSObject();
        ret.put("cancelled", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void deleteModel(PluginCall call) {
        ModelSpec spec = resolveSpec(call.getString("modelId", "qwen-1.5b"));
        if (spec.id.equals(activeDownloadId)) {
            cancelRequested.set(true);
        }
        LiteRtLmBridge.closeEngine();
        File f = getModelFile(spec);
        File tmp = getTempModelFile(spec);
        if (f.exists()) f.delete();
        if (tmp.exists()) tmp.delete();
        lastDownloadedBytes = 0;
        JSObject ret = new JSObject();
        ret.put("deleted", true);
        call.resolve(ret);
    }

    private boolean areNotificationsGranted() {
        Context ctx = getContext();
        if (Build.VERSION.SDK_INT >= 33) {
            if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                return false;
            }
        }
        return NotificationManagerCompat.from(ctx).areNotificationsEnabled();
    }

    private void sendTestAndroidNotification() {
        Context ctx = getContext();
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        String channelId = "tranche_ai_alerts";
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(channelId, "Tranche AI Alertes", NotificationManager.IMPORTANCE_DEFAULT);
            nm.createNotificationChannel(ch);
        }
        NotificationCompat.Builder builder = new NotificationCompat.Builder(ctx, channelId)
            .setSmallIcon(ctx.getApplicationInfo().icon)
            .setContentTitle("Tranche AI")
            .setContentText("Les notifications sont activées !")
            .setAutoCancel(true);
        nm.notify(101, builder.build());
    }

    @PluginMethod
    public void openExternalApkUrl(PluginCall call) {
        String url = call.getString("url", "");
        if (url == null || !url.matches("^https://github\\.com/Tranche-X1/tranche-ai-(android|releases)/releases/download/[A-Za-z0-9._/\\-]+\\.apk$")) {
            call.reject("URL APK non autorisee.");
            return;
        }
        if (getActivity() == null) {
            call.reject("Activite indisponible.");
            return;
        }
        getActivity().runOnUiThread(() -> {
            try {
                Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                getActivity().startActivity(i);
                call.resolve();
            } catch (Exception e) {
                call.reject("Impossible d ouvrir le lien APK.");
            }
        });
    }

    @PluginMethod
    public void getNotificationStatus(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("granted", areNotificationsGranted());
        call.resolve(ret);
    }

    @PluginMethod
    public void requestNotifications(PluginCall call) {
        if (areNotificationsGranted()) {
            sendTestAndroidNotification();
            JSObject ret = new JSObject();
            ret.put("granted", true);
            ret.put("openedSettings", false);
            call.resolve(ret);
            return;
        }
        if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(getContext(), Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(getActivity(), new String[]{Manifest.permission.POST_NOTIFICATIONS}, 1002);
            JSObject ret = new JSObject();
            ret.put("granted", false);
            ret.put("requested", true);
            call.resolve(ret);
            return;
        }
        Intent intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
            .putExtra(Settings.EXTRA_APP_PACKAGE, getContext().getPackageName());
        getActivity().startActivity(intent);
        JSObject ret = new JSObject();
        ret.put("granted", false);
        ret.put("openedSettings", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void generate(PluginCall call) {
        final ModelSpec spec = resolveSpec(call.getString("modelId", "qwen-1.5b"));
        String rawPrompt = call.getString("prompt", "");
        String rawSystem = call.getString("systemPrompt", "");
        if (rawPrompt == null || rawPrompt.trim().isEmpty()) {
            call.reject("Prompt vide.");
            return;
        }
        if (!isModelReady(spec)) {
            call.reject("Modele " + spec.displayName + " non telecharge. Ouvrez Parametres > Modele IA local.");
            return;
        }
        final String prompt = rawPrompt.length() > 6000 ? rawPrompt.substring(0, 6000) : rawPrompt;
        final String systemPrompt = rawSystem != null && rawSystem.length() > 1200 ? rawSystem.substring(0, 1200) : (rawSystem != null ? rawSystem : "");
        final boolean useGpu = Boolean.TRUE.equals(call.getBoolean("useGpu", false));
        final String modelPath = getModelFile(spec).getAbsolutePath();
        final String cacheDir = getContext().getCacheDir().getAbsolutePath();

        inferExecutor.execute(() -> {
            try {
                String reply = LiteRtLmBridge.generate(modelPath, cacheDir, systemPrompt, prompt, useGpu);
                JSObject ret = new JSObject();
                ret.put("text", reply != null ? reply : "");
                call.resolve(ret);
            } catch (OutOfMemoryError oom) {
                LiteRtLmBridge.closeEngine();
                call.reject("Memoire RAM insuffisante pour " + spec.displayName + ". Essayez Qwen2.5-1.5B ou Gemini/Groq.");
            } catch (Throwable e) {
                call.reject(e.getMessage() != null ? e.getMessage() : "Erreur moteur IA local LiteRT-LM.");
            }
        });
    }

    @Override
    protected void handleOnPause() {
        LiteRtLmBridge.closeEngine();
        super.handleOnPause();
    }

    @Override
    protected void handleOnDestroy() {
        cancelRequested.set(true);
        LiteRtLmBridge.closeEngine();
        super.handleOnDestroy();
    }
}
