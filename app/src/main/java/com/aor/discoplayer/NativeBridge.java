package com.aor.discoplayer;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.webkit.JavascriptInterface;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.Callable;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;

/**
 * window.DiscoAndroid in the WebView. Every method returns a JSON string.
 * JS calls arrive on a background thread; the player is touched only on the main thread.
 */
final class NativeBridge {

    private final MainActivity activity;
    private final Context ctx;
    private final Handler main = new Handler(Looper.getMainLooper());

    NativeBridge(MainActivity activity) {
        this.activity = activity;
        this.ctx = activity.getApplicationContext();
    }

    private interface PlayerCall {
        Object run(PlaybackService s) throws Exception;
    }

    /** Run on the main thread and wait for the result (max 4 s). */
    private String onMain(PlayerCall call) {
        Callable<String> task = () -> {
            PlaybackService s = PlaybackService.get();
            if (s == null || s.player() == null) {
                activity.connectService(); // Android killed it: start it again
                return err("El servicio de reproducción aún no está listo.");
            }
            Object r = call.run(s);
            if (r == null) return "{\"ok\":true}";
            return r.toString();
        };
        FutureTask<String> ft = new FutureTask<>(task);
        if (Looper.myLooper() == Looper.getMainLooper()) ft.run();
        else main.post(ft);
        try {
            return ft.get(4, TimeUnit.SECONDS);
        } catch (Exception e) {
            return err(e.getCause() != null ? e.getCause().getMessage() : e.getMessage());
        }
    }

    private static String err(String msg) {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", false);
            o.put("error", msg == null ? "Error" : msg);
        } catch (Exception ignored) {
        }
        return o.toString();
    }

    // ---------------------------------------------------------------- platform
    @JavascriptInterface
    public String info() {
        JSONObject o = new JSONObject();
        try {
            o.put("platform", "android");
            o.put("sdk", android.os.Build.VERSION.SDK_INT);
            o.put("ready", PlaybackService.get() != null);
            o.put("has_permission", activity.hasAudioPermission());
            try {
                android.content.pm.PackageInfo pi = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
                o.put("version", pi.versionName);
                o.put("version_code", android.os.Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode);
            } catch (Exception ignored) {
            }
        } catch (Exception ignored) {
        }
        return o.toString();
    }

    @JavascriptInterface
    public void requestPermission() {
        main.post(activity::requestAudioPermission);
    }

    @JavascriptInterface
    public void toast(String msg) {
        main.post(() -> Toast.makeText(ctx, msg, Toast.LENGTH_SHORT).show());
    }

    @JavascriptInterface
    public void exitApp() {
        main.post(() -> activity.moveTaskToBack(true));
    }

    /** Reconnect to the playback service (it may have been killed while paused). */
    @JavascriptInterface
    public void reconnect() {
        main.post(activity::connectService);
    }

    // ---------------------------------------------------------------- what played in the background
    @JavascriptInterface
    public String playbackMemory() {
        return PlaybackService.memory(ctx).toString();
    }

    @JavascriptInterface
    public void clearPlayed() {
        PlaybackService.clearPlayed(ctx);
    }

    // ---------------------------------------------------------------- lyrics (files, not localStorage)
    private File lyricsFile(String trackId) {
        File dir = new File(ctx.getFilesDir(), "lyrics");
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
        return new File(dir, MusicLibrary.sha1(trackId) + ".json");
    }

    @JavascriptInterface
    public String lyricsGet(String trackId) {
        File f = lyricsFile(trackId);
        if (!f.exists()) return "";
        byte[] b = MusicLibrary.readAll(f);
        return b == null ? "" : new String(b, java.nio.charset.StandardCharsets.UTF_8);
    }

    @JavascriptInterface
    public boolean lyricsSet(String trackId, String json) {
        if (trackId == null || json == null) return false;
        File f = lyricsFile(trackId);
        File tmp = new File(f.getPath() + ".tmp");
        try (FileOutputStream fos = new FileOutputStream(tmp)) {
            fos.write(json.getBytes(java.nio.charset.StandardCharsets.UTF_8));
        } catch (Exception e) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
            return false;
        }
        return tmp.renameTo(f);
    }

    @JavascriptInterface
    public void lyricsDel(String trackId) {
        //noinspection ResultOfMethodCallIgnored
        lyricsFile(trackId).delete();
    }

    // ---------------------------------------------------------------- async helpers
    /** Runs work off the JS thread and answers with window.__discoEvent("callback", {id, result}). */
    private void async(String callbackId, Callable<String> work) {
        new Thread(() -> {
            String result;
            try {
                result = work.call();
            } catch (Exception e) {
                result = err(e.getMessage());
            }
            activity.sendEvent("callback", "{\"id\":" + JSONObject.quote(callbackId) + ",\"result\":" + result + "}");
        }, "DiscoBridgeAsync").start();
    }

    // ---------------------------------------------------------------- library
    @JavascriptInterface
    public String getLibrary() {
        return MusicLibrary.scan(ctx).toString();
    }

    @JavascriptInterface
    public void getLibraryAsync(String callbackId) {
        async(callbackId, () -> MusicLibrary.scan(ctx).toString());
    }

    @JavascriptInterface
    public void httpGetAsync(String callbackId, String url) {
        async(callbackId, () -> JSONObject.quote(httpGet(url)));
    }

    @JavascriptInterface
    public void downloadCoverAsync(String callbackId, String url, String key) {
        async(callbackId, () -> JSONObject.quote(downloadCover(url, key)));
    }

    @JavascriptInterface
    public void pickAudio(String callbackId) {
        main.post(() -> activity.pickAudio(callbackId));
    }

    @JavascriptInterface
    public void pickFolder(String callbackId) {
        main.post(() -> activity.pickFolder(callbackId));
    }

    @JavascriptInterface
    public String customFolders() {
        return MusicLibrary.customFolders(ctx).toString();
    }

    @JavascriptInterface
    public void removeFolder(String treeUri) {
        MusicLibrary.removeFolder(ctx, treeUri);
    }

    @JavascriptInterface
    public void audioInfoAsync(String callbackId, String uri) {
        async(callbackId, () -> MusicLibrary.audioInfo(ctx, android.net.Uri.parse(uri)).toString());
    }

    @JavascriptInterface
    public void waveformAsync(String callbackId, String trackId, String uri) {
        async(callbackId, () -> Waveform.peaksJson(ctx, trackId, uri));
    }

    @JavascriptInterface
    public void pickImage(String callbackId, String key) {
        main.post(() -> activity.pickImage(callbackId, key));
    }

    // ---------------------------------------------------------------- playback
    @JavascriptInterface
    public String state() {
        return onMain(PlaybackService::state);
    }

    @JavascriptInterface
    public String queueIds() {
        return onMain(PlaybackService::queueIds);
    }

    @JavascriptInterface
    public String setQueue(String itemsJson, int index, double positionSec, boolean play) {
        return onMain(s -> {
            s.setQueue(new JSONArray(itemsJson), index, (long) (positionSec * 1000), play);
            return s.state();
        });
    }

    @JavascriptInterface
    public String syncQueue(String itemsJson, int index) {
        return onMain(s -> {
            s.syncQueue(new JSONArray(itemsJson), index);
            return s.state();
        });
    }

    @JavascriptInterface
    public String play() {
        return onMain(s -> {
            if (s.player().getPlaybackState() == androidx.media3.common.Player.STATE_IDLE) s.player().prepare();
            if (s.player().getPlaybackState() == androidx.media3.common.Player.STATE_ENDED) s.player().seekTo(0);
            s.player().play();
            return s.state();
        });
    }

    @JavascriptInterface
    public String pause() {
        return onMain(s -> {
            s.player().pause();
            return s.state();
        });
    }

    @JavascriptInterface
    public String next() {
        return onMain(s -> {
            if (s.player().hasNextMediaItem()) s.player().seekToNextMediaItem();
            else if (s.player().getMediaItemCount() > 0) s.player().seekTo(0, 0);
            s.player().play();
            return s.state();
        });
    }

    @JavascriptInterface
    public String prev() {
        return onMain(s -> {
            if (s.player().getCurrentPosition() > 3500 || !s.player().hasPreviousMediaItem()) s.player().seekTo(0);
            else s.player().seekToPreviousMediaItem();
            s.player().play();
            return s.state();
        });
    }

    @JavascriptInterface
    public String playIndex(int index) {
        return onMain(s -> {
            if (index >= 0 && index < s.player().getMediaItemCount()) {
                s.player().seekTo(index, 0);
                if (s.player().getPlaybackState() == androidx.media3.common.Player.STATE_IDLE) s.player().prepare();
                s.player().play();
            }
            return s.state();
        });
    }

    @JavascriptInterface
    public String seek(double seconds) {
        return onMain(s -> {
            s.player().seekTo((long) (Math.max(0, seconds) * 1000));
            return s.state();
        });
    }

    @JavascriptInterface
    public String setRepeat(String mode) {
        return onMain(s -> {
            int m = "one".equals(mode) ? androidx.media3.common.Player.REPEAT_MODE_ONE
                    : "off".equals(mode) ? androidx.media3.common.Player.REPEAT_MODE_OFF
                    : androidx.media3.common.Player.REPEAT_MODE_ALL;
            s.player().setRepeatMode(m);
            return null;
        });
    }

    @JavascriptInterface
    public String setVolume(double volume) {
        return onMain(s -> {
            s.player().setVolume((float) Math.max(0, Math.min(1, volume)));
            return null;
        });
    }

    @JavascriptInterface
    public String setSpeedPitch(double speed, double semitones, boolean linked) {
        return onMain(s -> {
            s.setSpeedPitch((float) speed, (float) semitones, linked);
            return null;
        });
    }

    @JavascriptInterface
    public String setSleep(double minutes, boolean endOfTrack) {
        return onMain(s -> {
            s.setSleep(minutes, endOfTrack);
            return s.state();
        });
    }

    @JavascriptInterface
    public String spectrum() {
        return onMain(s -> {
            float[] v = s.spectrum();
            StringBuilder sb = new StringBuilder(v.length * 6).append('[');
            for (int i = 0; i < v.length; i++) {
                if (i > 0) sb.append(',');
                sb.append(Math.round(v[i] * 1000) / 1000.0);
            }
            return sb.append(']').toString();
        });
    }

    // ---------------------------------------------------------------- DSP (works before the service exists)
    @JavascriptInterface
    public void setEq(boolean enabled, double preamp, String bandsJson) {
        try {
            JSONArray a = new JSONArray(bandsJson);
            float[] bands = new float[10];
            for (int i = 0; i < 10 && i < a.length(); i++) bands[i] = (float) a.optDouble(i, 0);
            DiscoDsp.get().setEq(enabled, (float) preamp, bands);
        } catch (Exception ignored) {
        }
    }

    @JavascriptInterface
    public void setRoom(String paramsJson) {
        try {
            JSONObject p = new JSONObject(paramsJson);
            DiscoDsp.get().setRoom(
                    (float) p.optDouble("room_size", 0), (float) p.optDouble("damping", 0.5),
                    (float) p.optDouble("wet_level", 0), (float) p.optDouble("dry_level", 1),
                    (float) p.optDouble("width", 1), (float) p.optDouble("delay_seconds", 0),
                    (float) p.optDouble("delay_feedback", 0), (float) p.optDouble("delay_mix", 0),
                    (float) p.optDouble("chorus_mix", 0), p.optBoolean("compressor", false));
        } catch (Exception ignored) {
        }
    }

    // ---------------------------------------------------------------- network (cover search)
    @JavascriptInterface
    public String httpGet(String url) {
        HttpURLConnection con = null;
        try {
            con = (HttpURLConnection) new URL(url).openConnection();
            con.setConnectTimeout(7000);
            con.setReadTimeout(9000);
            con.setRequestProperty("User-Agent", "DiscoMusicPlayer/1.4 (Android)");
            con.setRequestProperty("Accept", "application/json");
            if (con.getResponseCode() != 200) return "";
            try (InputStream in = con.getInputStream()) {
                return new String(MusicLibrary.readAll(in), "UTF-8");
            }
        } catch (Exception e) {
            return "";
        } finally {
            if (con != null) con.disconnect();
        }
    }

    /** Downloads an image into files/covers and returns its file name ("" on failure). */
    @JavascriptInterface
    public String downloadCover(String url, String key) {
        HttpURLConnection con = null;
        try {
            con = (HttpURLConnection) new URL(url).openConnection();
            con.setConnectTimeout(8000);
            con.setReadTimeout(12000);
            con.setInstanceFollowRedirects(true);
            con.setRequestProperty("User-Agent", "DiscoMusicPlayer/1.4 (Android)");
            if (con.getResponseCode() != 200) return "";
            byte[] data;
            try (InputStream in = con.getInputStream()) {
                data = MusicLibrary.readAll(in);
            }
            return saveCover(ctx, data, key);
        } catch (Exception e) {
            return "";
        } finally {
            if (con != null) con.disconnect();
        }
    }

    /** Removes a cover the user replaced or reset (only files inside files/covers). */
    @JavascriptInterface
    public void deleteCover(String name) {
        if (name == null || name.isEmpty() || name.contains("/") || name.contains("..")) return;
        //noinspection ResultOfMethodCallIgnored
        new File(new File(ctx.getFilesDir(), "covers"), name).delete();
    }

    static String saveCover(Context ctx, byte[] data, String key) {
        if (data == null || data.length < 100) return "";
        if (android.graphics.BitmapFactory.decodeByteArray(data, 0, data.length) == null) return "";
        File dir = new File(ctx.getFilesDir(), "covers");
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
        String name = key.replaceAll("[^A-Za-z0-9_-]", "_") + "_" + System.currentTimeMillis() + ".jpg";
        File tmp = new File(dir, name + ".tmp");
        try (FileOutputStream fos = new FileOutputStream(tmp)) {
            fos.write(data);
        } catch (Exception e) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
            return "";
        }
        if (!tmp.renameTo(new File(dir, name))) return "";
        return name;
    }
}
