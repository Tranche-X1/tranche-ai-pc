package com.tranche.ai;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.os.Bundle;
import android.view.View;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private static final int REQ_AUDIO_PERM = 1001;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(TrancheLocalLlmPlugin.class);
        registerPlugin(TrancheSpeechPlugin.class);
        registerPlugin(TrancheOutlookPlugin.class);
        registerPlugin(TrancheMcpPlugin.class);
        registerPlugin(TrancheGooglePlugin.class);
        super.onCreate(savedInstanceState);

        int darkBg = Color.parseColor("#07090f");
        getWindow().setStatusBarColor(darkBg);
        getWindow().setNavigationBarColor(darkBg);
        getWindow().getDecorView().setBackgroundColor(darkBg);
        WindowInsetsControllerCompat ctrl = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (ctrl != null) {
            ctrl.setAppearanceLightStatusBars(false);
            ctrl.setAppearanceLightNavigationBars(false);
        }
        View root = findViewById(android.R.id.content);
        if (root != null) {
            root.setBackgroundColor(darkBg);
            ViewCompat.setOnApplyWindowInsetsListener(root, (v, windowInsets) -> {
                Insets bars = windowInsets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.ime());
                v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return WindowInsetsCompat.CONSUMED;
            });
        }

        if (getBridge() != null && getBridge().getWebView() != null) {
            WebView wv = getBridge().getWebView();
            wv.setBackgroundColor(darkBg);
            wv.setHorizontalScrollBarEnabled(false);
            wv.setVerticalScrollBarEnabled(false);
            wv.setOverScrollMode(View.OVER_SCROLL_NEVER);
            WebSettings ws = wv.getSettings();
            ws.setSupportZoom(false);
            ws.setBuiltInZoomControls(false);
            ws.setDisplayZoomControls(false);
            ws.setLoadWithOverviewMode(false);
            ws.setUseWideViewPort(false);
        }

        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(this, new String[]{Manifest.permission.RECORD_AUDIO}, REQ_AUDIO_PERM);
        }
        if (getIntent() != null && getIntent().getData() != null) {
            TrancheGooglePlugin.handleOAuthRedirect(getIntent().getData());
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (intent != null && intent.getData() != null) {
            TrancheGooglePlugin.handleOAuthRedirect(intent.getData());
        }
    }
}
