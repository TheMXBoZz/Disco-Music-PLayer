package com.aor.discoplayer;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ComponentName;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.WindowInsets;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.window.OnBackInvokedDispatcher;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.content.ContextCompat;
import androidx.media3.session.MediaController;
import androidx.media3.session.SessionToken;
import androidx.webkit.WebViewAssetLoader;

import com.google.common.util.concurrent.ListenableFuture;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.InputStream;

public class MainActivity extends Activity {

    private static final int REQ_PERMS = 41;
    private static final int REQ_AUDIO = 42;
    private static final int REQ_IMAGE = 43;
    private static final int REQ_FOLDER = 44;
    private static final String HOST = "appassets.androidplatform.net";

    private WebView web;
    private FrameLayout root;
    private ListenableFuture<MediaController> controllerFuture;
    private String pendingCallback;
    private String pendingImageKey;
    private boolean connecting = false;
    private int connectionGen = 0;

    @SuppressLint({"SetJavaScriptEnabled", "JavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        LegacyData.migrate(this);
        getWindow().getDecorView().setBackgroundColor(Color.BLACK);

        if ((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true);
        }

        web = new WebView(this);
        web.setBackgroundColor(Color.BLACK);

        // Android 15+ draws apps edge-to-edge. A WebView ignores its own padding, so it lives
        // inside a container that is padded by the status bar, notch, navigation bar and keyboard.
        root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        root.addView(web, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        setContentView(root);
        root.setOnApplyWindowInsetsListener((View v, WindowInsets insets) -> {
            int top, bottom, left, right;
            if (Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                android.graphics.Insets ime = insets.getInsets(WindowInsets.Type.ime());
                top = bars.top;
                bottom = Math.max(bars.bottom, ime.bottom);
                left = bars.left;
                right = bars.right;
            } else {
                top = insets.getSystemWindowInsetTop();
                bottom = insets.getSystemWindowInsetBottom();
                left = insets.getSystemWindowInsetLeft();
                right = insets.getSystemWindowInsetRight();
            }
            v.setPadding(left, top, right, bottom);
            return Build.VERSION.SDK_INT >= 30 ? WindowInsets.CONSUMED : insets.consumeSystemWindowInsets();
        });
        // Same behaviour on every Android version: draw behind the bars (black) and pad the UI.
        getWindow().setStatusBarColor(Color.TRANSPARENT);
        getWindow().setNavigationBarColor(Color.TRANSPARENT);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
        } else {
            //noinspection deprecation
            getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
        }
        root.requestApplyInsets();
        if (Build.VERSION.SDK_INT >= 30 && getWindow().getInsetsController() != null) {
            // white status bar icons on the dark UI
            getWindow().getInsetsController().setSystemBarsAppearance(0,
                    android.view.WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                            | android.view.WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS);
        }

        WebSettings ws = web.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setDatabaseEnabled(true);
        ws.setMediaPlaybackRequiresUserGesture(false);
        ws.setAllowFileAccess(false);
        ws.setAllowContentAccess(false);
        ws.setTextZoom(100);

        File covers = new File(getFilesDir(), "covers");
        //noinspection ResultOfMethodCallIgnored
        covers.mkdirs();
        WebViewAssetLoader loader = new WebViewAssetLoader.Builder()
                .setDomain(HOST)
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .addPathHandler("/covers/", new WebViewAssetLoader.InternalStoragePathHandler(this, covers))
                .addPathHandler("/art/", path -> {
                    byte[] data = MusicLibrary.artwork(getApplicationContext(), path);
                    if (data == null) {
                        return new WebResourceResponse("image/jpeg", null, 404, "Not Found",
                                new java.util.HashMap<>(), new ByteArrayInputStream(new byte[0]));
                    }
                    return new WebResourceResponse("image/jpeg", null, new ByteArrayInputStream(data));
                })
                .build();

        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return loader.shouldInterceptRequest(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri u = request.getUrl();
                if (HOST.equals(u.getHost())) return false;
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, u));
                } catch (Exception ignored) {
                }
                return true;
            }
        });
        web.setWebChromeClient(new WebChromeClient());
        web.addJavascriptInterface(new NativeBridge(this), "DiscoAndroid");
        web.loadUrl("https://" + HOST + "/assets/ui/index.html");

        // Connecting a controller starts PlaybackService (it then lives on for background playback)
        connectService();

        // Android 16+ (targetSdk 36) no longer calls onBackPressed(): the back button/gesture
        // left the app instead of closing menus or going back to "reproduciendo".
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::handleBack);
        }

        if (!hasAudioPermission()) requestAudioPermission();
    }

    @Nullable
    private MediaController currentController() {
        if (controllerFuture == null || !controllerFuture.isDone()) return null;
        try {
            return controllerFuture.get();
        } catch (Exception e) {
            return null;
        }
    }

    /**
     * Connects (or reconnects) to PlaybackService. Android can kill the service after a long
     * pause in the background; before, the UI never reconnected and every button answered
     * "el servicio aún no está listo" until the app was closed.
     */
    void connectService() {
        if (connecting) return;
        MediaController c = currentController();
        if (c != null && c.isConnected() && PlaybackService.get() != null) {
            sendEvent("service_ready", "{}");
            return;
        }
        connecting = true;
        final int gen = ++connectionGen;
        if (controllerFuture != null) MediaController.releaseFuture(controllerFuture);
        SessionToken token = new SessionToken(this, new ComponentName(this, PlaybackService.class));
        controllerFuture = new MediaController.Builder(this, token)
                .setListener(new MediaController.Listener() {
                    @Override
                    public void onDisconnected(@NonNull MediaController controller) {
                        if (gen == connectionGen) sendEvent("service_lost", "{}");
                    }
                })
                .buildAsync();
        controllerFuture.addListener(() -> {
            if (gen != connectionGen) return;
            connecting = false;
            if (currentController() != null) sendEvent("service_ready", "{}");
        }, ContextCompat.getMainExecutor(this));
    }

    private void handleBack() {
        if (web == null) {
            moveTaskToBack(true);
            return;
        }
        // Let the UI go back to "now playing" first; then just send the app to the background
        web.evaluateJavascript("window.__discoBack ? window.__discoBack() : false", value -> {
            if (!"true".equals(value)) moveTaskToBack(true);
        });
    }

    @Override
    protected void onStart() {
        super.onStart();
        if (web != null) {
            web.onResume();
            web.resumeTimers();
        }
        DiscoDsp.get().setSpectrumEnabled(true);
        if (PlaybackService.get() == null) connectService();
        sendEvent("visible", "{\"visible\":true}");
    }

    @Override
    protected void onStop() {
        // Screen off / app in background: no UI rendering, no JS timers, no spectrum FFT.
        // Playback, the queue and the notification keep running in PlaybackService.
        DiscoDsp.get().setSpectrumEnabled(false);
        if (web != null) {
            web.onPause();
            web.pauseTimers();
        }
        super.onStop();
    }

    @Override
    protected void onDestroy() {
        connectionGen++; // the release below must not send "service_lost" to a dead page
        if (controllerFuture != null) MediaController.releaseFuture(controllerFuture);
        if (web != null) {
            web.removeJavascriptInterface("DiscoAndroid");
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }

    /** Android 12 and older (13-15 too when the system still uses the legacy path). */
    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        handleBack();
    }

    // ---------------------------------------------------------------- JS events
    void sendEvent(String name, String json) {
        if (web == null) return;
        String js = "window.__discoEvent && window.__discoEvent(" + JSONObject.quote(name) + "," + json + ")";
        runOnUiThread(() -> {
            if (web != null) web.evaluateJavascript(js, null);
        });
    }

    // ---------------------------------------------------------------- permissions
    boolean hasAudioPermission() {
        String perm = Build.VERSION.SDK_INT >= 33 ? Manifest.permission.READ_MEDIA_AUDIO : Manifest.permission.READ_EXTERNAL_STORAGE;
        return checkSelfPermission(perm) == PackageManager.PERMISSION_GRANTED;
    }

    void requestAudioPermission() {
        if (Build.VERSION.SDK_INT >= 33) {
            requestPermissions(new String[]{Manifest.permission.READ_MEDIA_AUDIO, Manifest.permission.POST_NOTIFICATIONS}, REQ_PERMS);
        } else {
            requestPermissions(new String[]{Manifest.permission.READ_EXTERNAL_STORAGE}, REQ_PERMS);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, @NonNull String[] permissions, @NonNull int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_PERMS) {
            sendEvent("permission", "{\"granted\":" + hasAudioPermission() + "}");
        }
    }

    // ---------------------------------------------------------------- pickers
    void pickAudio(String callbackId) {
        pendingCallback = callbackId;
        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.setType("audio/*");
        i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        try {
            startActivityForResult(i, REQ_AUDIO);
        } catch (Exception e) {
            sendEvent("callback", "{\"id\":" + JSONObject.quote(callbackId) + ",\"result\":{\"ok\":false}}");
        }
    }

    void pickImage(String callbackId, String key) {
        pendingCallback = callbackId;
        pendingImageKey = key;
        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.setType("image/*");
        try {
            startActivityForResult(i, REQ_IMAGE);
        } catch (Exception e) {
            sendEvent("callback", "{\"id\":" + JSONObject.quote(callbackId) + ",\"result\":{\"ok\":false}}");
        }
    }

    void pickFolder(String callbackId) {
        pendingCallback = callbackId;
        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        try {
            startActivityForResult(i, REQ_FOLDER);
        } catch (Exception e) {
            sendEvent("callback", "{\"id\":" + JSONObject.quote(callbackId) + ",\"result\":{\"ok\":false}}");
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        String cb = pendingCallback;
        pendingCallback = null;
        if (cb == null) return;
        if (resultCode != RESULT_OK || data == null) {
            sendEvent("callback", "{\"id\":" + JSONObject.quote(cb) + ",\"result\":{\"ok\":false,\"cancelled\":true}}");
            return;
        }
        if (requestCode == REQ_FOLDER) {
            Uri tree = data.getData();
            new Thread(() -> {
                boolean ok = false;
                String name = "";
                try {
                    getContentResolver().takePersistableUriPermission(tree, Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    name = MusicLibrary.addFolder(getApplicationContext(), tree);
                    ok = true;
                } catch (Exception ignored) {
                }
                sendEvent("callback", "{\"id\":" + JSONObject.quote(cb) + ",\"result\":{\"ok\":" + ok
                        + ",\"name\":" + JSONObject.quote(name) + "}}");
            }).start();
            return;
        }
        if (requestCode == REQ_AUDIO) {
            new Thread(() -> {
                JSONArray tracks = new JSONArray();
                java.util.List<Uri> uris = new java.util.ArrayList<>();
                if (data.getClipData() != null) {
                    for (int k = 0; k < data.getClipData().getItemCount(); k++) uris.add(data.getClipData().getItemAt(k).getUri());
                } else if (data.getData() != null) {
                    uris.add(data.getData());
                }
                for (Uri u : uris) {
                    try {
                        getContentResolver().takePersistableUriPermission(u, Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    } catch (Exception ignored) {
                    }
                    tracks.put(MusicLibrary.addLooseFile(getApplicationContext(), u));
                }
                sendEvent("callback", "{\"id\":" + JSONObject.quote(cb) + ",\"result\":{\"ok\":true,\"tracks\":" + tracks + "}}");
            }).start();
        } else if (requestCode == REQ_IMAGE) {
            Uri u = data.getData();
            String key = pendingImageKey == null ? "cover" : pendingImageKey;
            new Thread(() -> {
                String name = "";
                try (InputStream in = getContentResolver().openInputStream(u)) {
                    if (in != null) name = NativeBridge.saveCover(getApplicationContext(), MusicLibrary.readAll(in), key);
                } catch (Exception ignored) {
                }
                sendEvent("callback", "{\"id\":" + JSONObject.quote(cb) + ",\"result\":{\"ok\":" + !name.isEmpty()
                        + ",\"cover_file\":" + JSONObject.quote(name) + "}}");
            }).start();
        }
    }
}
