package com.aor.discoplayer;

import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.PlaybackParameters;
import androidx.media3.common.Player;
import androidx.media3.common.audio.AudioProcessor;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.audio.AudioSink;
import androidx.media3.exoplayer.audio.DefaultAudioSink;
import androidx.media3.session.MediaSession;
import androidx.media3.session.MediaSessionService;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.util.ArrayList;
import java.util.List;

/**
 * Background playback: ExoPlayer + MediaSession (notification, lock screen, headset buttons).
 * The queue lives here so tracks keep advancing with the screen off.
 */
public class PlaybackService extends MediaSessionService {

    private static volatile PlaybackService instance;

    @Nullable
    public static PlaybackService get() {
        return instance;
    }

    private ExoPlayer player;
    private MediaSession session;
    private final Handler main = new Handler(Looper.getMainLooper());

    private volatile String pendingError = null;
    private int consecutiveErrors = 0;

    private long sleepDeadline = 0; // elapsedRealtime ms
    private boolean sleepEndOfTrack = false;
    private final Runnable sleepRunnable = () -> {
        sleepDeadline = 0;
        if (player != null) player.pause();
        pendingError = "Temporizador: reproducción en pausa.";
    };

    private long lastSpecPos = -1;
    private String lastSpecId = null;

    // ---- remembered here because the page is frozen while the screen is off
    private static final String MEMORY = "disco_playback";
    private final java.util.concurrent.ExecutorService artLoader =
            java.util.concurrent.Executors.newSingleThreadExecutor();
    private final Runnable positionSaver = new Runnable() {
        @Override
        public void run() {
            savePosition();
            if (player != null && player.isPlaying()) main.postDelayed(this, 5000);
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        LegacyData.migrate(this);
        instance = this;

        DefaultRenderersFactory renderers = new DefaultRenderersFactory(this) {
            @Override
            protected AudioSink buildAudioSink(@NonNull Context context, boolean enableFloatOutput,
                                               boolean enableAudioTrackPlaybackParams) {
                return new DefaultAudioSink.Builder(context)
                        .setAudioProcessors(new AudioProcessor[]{DiscoDsp.get()})
                        .build();
            }
        };

        player = new ExoPlayer.Builder(this, renderers)
                .setAudioAttributes(new AudioAttributes.Builder()
                        .setUsage(C.USAGE_MEDIA)
                        .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                        .build(), true)
                .setHandleAudioBecomingNoisy(true)
                .setWakeMode(C.WAKE_MODE_LOCAL)
                .build();
        player.setRepeatMode(Player.REPEAT_MODE_ALL);
        player.addListener(new Player.Listener() {
            @Override
            public void onPlayerError(@NonNull PlaybackException error) {
                MediaItem item = player.getCurrentMediaItem();
                String title = item != null && item.mediaMetadata.title != null ? item.mediaMetadata.title.toString() : "la pista";
                pendingError = "No se pudo reproducir \"" + title + "\". Se saltó a la siguiente.";
                consecutiveErrors++;
                // Never get stuck on a broken file: skip it (up to 10 in a row)
                if (consecutiveErrors <= 10 && player.getMediaItemCount() > 1) {
                    int next = player.getNextMediaItemIndex();
                    if (next == C.INDEX_UNSET) {
                        if (player.getRepeatMode() == Player.REPEAT_MODE_OFF) {
                            // last song with repeat off: stop here instead of jumping to the first one
                            pendingError = "No se pudo reproducir \"" + title + "\" (era la última de la cola).";
                            player.seekTo(0, 0);
                            player.pause();
                            player.prepare();
                            return;
                        }
                        next = 0;
                    }
                    player.seekTo(next, 0);
                    player.prepare();
                    player.play();
                } else {
                    pendingError = "No se pudo reproducir \"" + title + "\".";
                }
            }

            @Override
            public void onPlaybackStateChanged(int state) {
                if (state == Player.STATE_READY) consecutiveErrors = 0;
            }

            @Override
            public void onIsPlayingChanged(boolean isPlaying) {
                main.removeCallbacks(positionSaver);
                if (isPlaying) main.postDelayed(positionSaver, 5000);
                else savePosition();
            }

            @Override
            public void onMediaItemTransition(@Nullable MediaItem mediaItem, int reason) {
                if (mediaItem != null) {
                    rememberPlayed(mediaItem.mediaId);
                    savePosition();
                    loadArtworkFor(mediaItem);
                }
                if (sleepEndOfTrack && reason == Player.MEDIA_ITEM_TRANSITION_REASON_AUTO) {
                    sleepEndOfTrack = false;
                    player.setPauseAtEndOfMediaItems(false);
                }
            }

            @Override
            public void onPlayWhenReadyChanged(boolean playWhenReady, int reason) {
                if (!playWhenReady && reason == Player.PLAY_WHEN_READY_CHANGE_REASON_END_OF_MEDIA_ITEM && sleepEndOfTrack) {
                    sleepEndOfTrack = false;
                    player.setPauseAtEndOfMediaItems(false);
                    pendingError = "Temporizador: se detuvo al terminar la pista.";
                }
            }
        });

        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        session = new MediaSession.Builder(this, player).setSessionActivity(pi).build();
    }

    @Nullable
    @Override
    public MediaSession onGetSession(@NonNull MediaSession.ControllerInfo controllerInfo) {
        return session;
    }

    @Override
    public void onTaskRemoved(@Nullable Intent rootIntent) {
        // Closing the app from recents keeps the music only if it is playing.
        if (player == null || !player.getPlayWhenReady() || player.getMediaItemCount() == 0) {
            stopSelf();
        }
    }

    @Override
    public void onDestroy() {
        savePosition();
        main.removeCallbacks(positionSaver);
        artLoader.shutdownNow();
        main.removeCallbacks(sleepRunnable);
        if (session != null) session.release();
        if (player != null) player.release();
        session = null;
        player = null;
        instance = null;
        super.onDestroy();
    }

    // ================================================================ API (main thread only)
    public ExoPlayer player() {
        return player;
    }

    static MediaItem buildItem(Context ctx, JSONObject o) {
        String id = o.optString("id");
        MediaMetadata.Builder md = new MediaMetadata.Builder()
                .setTitle(o.optString("title", ""))
                .setArtist(o.optString("artist", ""))
                .setAlbumTitle(o.optString("album", ""));
        String cover = o.optString("cover_file", "");
        String art = o.optString("art", "");
        if (!art.isEmpty()) {
            Bundle extras = new Bundle();
            extras.putString("art", art);
            md.setExtras(extras);
        }
        File coverFile = null;
        if (!cover.isEmpty()) {
            File f = new File(new File(ctx.getFilesDir(), "covers"), cover);
            if (f.exists()) coverFile = f;
        }
        // Album art of the song itself (before, only covers chosen by hand reached the
        // notification / lock screen). If it is not extracted yet, loadArtworkFor() adds it.
        if (coverFile == null && !art.isEmpty()) {
            File f = MusicLibrary.artFile(ctx, art);
            if (f.length() > 0) coverFile = f;
        }
        if (coverFile != null) md.setArtworkUri(Uri.fromFile(coverFile));
        return new MediaItem.Builder()
                .setMediaId(id)
                .setUri(Uri.parse(o.optString("uri")))
                .setMediaMetadata(md.build())
                .build();
    }

    static List<MediaItem> buildItems(Context ctx, JSONArray arr) throws JSONException {
        List<MediaItem> out = new ArrayList<>(arr.length());
        for (int i = 0; i < arr.length(); i++) out.add(buildItem(ctx, arr.getJSONObject(i)));
        return out;
    }

    /** Replace the whole queue and start at index. */
    public void setQueue(JSONArray items, int index, long positionMs, boolean play) throws JSONException {
        List<MediaItem> list = buildItems(this, items);
        if (list.isEmpty()) return;
        index = Math.max(0, Math.min(index, list.size() - 1));
        consecutiveErrors = 0;
        player.setMediaItems(list, index, Math.max(0, positionMs));
        player.prepare();
        player.setPlayWhenReady(play);
        MediaItem cur = player.getCurrentMediaItem();
        if (cur != null) loadArtworkFor(cur);
    }

    /** Extracts the song's cover in the background and puts it on the notification. */
    private void loadArtworkFor(MediaItem item) {
        if (item.mediaMetadata.artworkUri != null || item.mediaMetadata.extras == null) return;
        final String art = item.mediaMetadata.extras.getString("art", "");
        final String mediaId = item.mediaId;
        if (art.isEmpty()) return;
        try {
            artLoader.execute(() -> {
                byte[] data = MusicLibrary.artwork(getApplicationContext(), art);
                if (data == null) return;
                File f = MusicLibrary.artFile(getApplicationContext(), art);
                if (f.length() == 0) return;
                main.post(() -> {
                    if (player == null) return;
                    for (int i = 0; i < player.getMediaItemCount(); i++) {
                        MediaItem it = player.getMediaItemAt(i);
                        if (!it.mediaId.equals(mediaId) || it.mediaMetadata.artworkUri != null) continue;
                        MediaItem updated = it.buildUpon()
                                .setMediaMetadata(it.mediaMetadata.buildUpon().setArtworkUri(Uri.fromFile(f)).build())
                                .build();
                        // same URI: ExoPlayer updates the metadata without interrupting playback
                        player.replaceMediaItem(i, updated);
                    }
                });
            });
        } catch (Exception ignored) {
            // executor already shut down (service closing)
        }
    }

    // ---------------------------------------------------------------- playback memory
    private void savePosition() {
        if (player == null) return;
        MediaItem item = player.getCurrentMediaItem();
        if (item == null) return;
        getSharedPreferences(MEMORY, MODE_PRIVATE).edit()
                .putString("last_id", item.mediaId)
                .putLong("last_pos", Math.max(0, player.getCurrentPosition()))
                .apply();
    }

    private void rememberPlayed(String mediaId) {
        SharedPreferences sp = getSharedPreferences(MEMORY, MODE_PRIVATE);
        JSONArray old;
        try {
            old = new JSONArray(sp.getString("played", "[]"));
        } catch (JSONException e) {
            old = new JSONArray();
        }
        JSONArray next = new JSONArray();
        int start = Math.max(0, old.length() - 99);
        for (int i = start; i < old.length(); i++) {
            String id = old.optString(i);
            if (!id.equals(mediaId)) next.put(id);
        }
        next.put(mediaId); // oldest first, newest last
        sp.edit().putString("played", next.toString()).apply();
    }

    static JSONObject memory(Context ctx) {
        SharedPreferences sp = ctx.getSharedPreferences(MEMORY, MODE_PRIVATE);
        JSONObject o = new JSONObject();
        try {
            o.put("last_id", sp.getString("last_id", ""));
            o.put("last_pos", sp.getLong("last_pos", 0));
            o.put("played", new JSONArray(sp.getString("played", "[]")));
        } catch (JSONException ignored) {
        }
        return o;
    }

    static void clearPlayed(Context ctx) {
        ctx.getSharedPreferences(MEMORY, MODE_PRIVATE).edit().remove("played").apply();
    }

    /**
     * Re-order / add / remove queue items while the current song keeps playing untouched.
     * items[index] must be the current item; everything else is rebuilt around it.
     */
    public void syncQueue(JSONArray items, int index) throws JSONException {
        MediaItem current = player.getCurrentMediaItem();
        List<MediaItem> list = buildItems(this, items);
        if (list.isEmpty()) {
            player.clearMediaItems();
            return;
        }
        index = Math.max(0, Math.min(index, list.size() - 1));
        if (current == null || !current.mediaId.equals(list.get(index).mediaId)) {
            long pos = player.getCurrentPosition();
            boolean play = player.getPlayWhenReady();
            player.setMediaItems(list, index, current == null ? 0 : pos);
            player.prepare();
            player.setPlayWhenReady(play);
            return;
        }
        int cur = player.getCurrentMediaItemIndex();
        int count = player.getMediaItemCount();
        if (cur + 1 < count) player.removeMediaItems(cur + 1, count);
        if (cur > 0) player.removeMediaItems(0, cur);
        if (index > 0) player.addMediaItems(0, list.subList(0, index));
        if (index + 1 < list.size()) player.addMediaItems(list.subList(index + 1, list.size()));
    }

    public JSONObject state() throws JSONException {
        JSONObject o = new JSONObject();
        o.put("playing", player.isPlaying() || (player.getPlayWhenReady() && player.getPlaybackState() == Player.STATE_BUFFERING));
        o.put("play_when_ready", player.getPlayWhenReady());
        o.put("position", player.getCurrentPosition() / 1000.0);
        long dur = player.getDuration();
        o.put("duration", dur == C.TIME_UNSET ? 0 : dur / 1000.0);
        o.put("index", player.getCurrentMediaItemIndex());
        o.put("count", player.getMediaItemCount());
        MediaItem item = player.getCurrentMediaItem();
        o.put("media_id", item == null ? JSONObject.NULL : item.mediaId);
        o.put("ended", player.getPlaybackState() == Player.STATE_ENDED);
        String err = pendingError;
        pendingError = null;
        o.put("error", err == null ? JSONObject.NULL : err);
        if (sleepDeadline > 0 || sleepEndOfTrack) {
            JSONObject s = new JSONObject();
            s.put("remaining", sleepDeadline > 0 ? Math.max(0, (sleepDeadline - SystemClock.elapsedRealtime()) / 1000) : 0);
            s.put("end_of_track", sleepEndOfTrack);
            o.put("sleep", s);
        } else {
            o.put("sleep", JSONObject.NULL);
        }
        return o;
    }

    public JSONArray queueIds() {
        JSONArray a = new JSONArray();
        for (int i = 0; i < player.getMediaItemCount(); i++) a.put(player.getMediaItemAt(i).mediaId);
        return a;
    }

    public void setSpeedPitch(float speed, float semitones, boolean linked) {
        speed = Math.max(0.5f, Math.min(2.0f, speed));
        float pitch = linked ? speed : (float) Math.pow(2.0, Math.max(-12f, Math.min(12f, semitones)) / 12.0);
        player.setPlaybackParameters(new PlaybackParameters(speed, pitch));
    }

    public void setSleep(double minutes, boolean endOfTrack) {
        main.removeCallbacks(sleepRunnable);
        sleepDeadline = 0;
        sleepEndOfTrack = endOfTrack;
        player.setPauseAtEndOfMediaItems(endOfTrack);
        if (minutes > 0) {
            long ms = (long) (minutes * 60_000);
            sleepDeadline = SystemClock.elapsedRealtime() + ms;
            main.postDelayed(sleepRunnable, ms);
        }
    }

    public float[] spectrum() {
        boolean playing = player.isPlaying();
        long pos = player.getCurrentPosition();
        MediaItem item = player.getCurrentMediaItem();
        String id = item == null ? null : item.mediaId;
        double elapsed;
        if (lastSpecPos < 0 || id == null || !id.equals(lastSpecId)) {
            elapsed = Math.max(0, pos);
        } else {
            elapsed = pos - lastSpecPos;
            if (elapsed < 0 || elapsed > 1500) elapsed = 0;
        }
        lastSpecPos = pos;
        lastSpecId = id;
        return DiscoDsp.get().takeSpectrum(elapsed, playing);
    }
}
