package com.aor.discoplayer;

import android.content.Context;
import android.media.AudioFormat;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.net.Uri;
import android.os.Process;

import org.json.JSONArray;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;

/**
 * Peaks for the waveform seek bar. Instead of decoding the whole file (heavy for hour-long
 * mixes, and it heats the phone) it decodes a short window at each of BINS points.
 * Results are cached in files/waves.
 */
final class Waveform {
    private Waveform() {}

    static final int BINS = 200;
    private static final double WINDOW_SEC = 0.25;
    private static final Object LOCK = new Object();

    static String peaksJson(Context ctx, String trackId, String uriStr) {
        File dir = new File(ctx.getFilesDir(), "waves");
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
        File cache = new File(dir, trackId.replaceAll("[^A-Za-z0-9_-]", "_") + ".json");
        if (cache.exists()) {
            byte[] b = MusicLibrary.readAll(cache);
            if (b != null && b.length > 2) return new String(b);
        }
        double[] levels;
        synchronized (LOCK) {
            int prio = Process.getThreadPriority(Process.myTid());
            Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND);
            try {
                levels = sample(ctx, Uri.parse(uriStr));
            } finally {
                Process.setThreadPriority(prio);
            }
        }
        if (levels == null) return "[]";
        String json = normalize(levels).toString();
        try (FileOutputStream fos = new FileOutputStream(cache)) {
            fos.write(json.getBytes());
        } catch (Exception ignored) {
        }
        return json;
    }

    private static double[] sample(Context ctx, Uri uri) {
        MediaExtractor ex = new MediaExtractor();
        MediaCodec codec = null;
        try {
            ex.setDataSource(ctx, uri, null);
            int track = -1;
            MediaFormat fmt = null;
            for (int i = 0; i < ex.getTrackCount(); i++) {
                MediaFormat f = ex.getTrackFormat(i);
                String mime = f.getString(MediaFormat.KEY_MIME);
                if (mime != null && mime.startsWith("audio/")) {
                    track = i;
                    fmt = f;
                    break;
                }
            }
            if (track < 0) return null;
            ex.selectTrack(track);
            long durUs = fmt.containsKey(MediaFormat.KEY_DURATION) ? fmt.getLong(MediaFormat.KEY_DURATION) : 0;
            if (durUs <= 0) return null;
            int sampleRate = fmt.containsKey(MediaFormat.KEY_SAMPLE_RATE) ? fmt.getInteger(MediaFormat.KEY_SAMPLE_RATE) : 44100;
            codec = MediaCodec.createDecoderByType(fmt.getString(MediaFormat.KEY_MIME));
            codec.configure(fmt, null, null, 0);
            codec.start();

            int pcmEncoding = AudioFormat.ENCODING_PCM_16BIT;
            int channels = fmt.containsKey(MediaFormat.KEY_CHANNEL_COUNT) ? fmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT) : 2;
            double[] out = new double[BINS];
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            long wantSamples = (long) (sampleRate * WINDOW_SEC);

            for (int b = 0; b < BINS; b++) {
                long t = (long) ((b + 0.5) / BINS * durUs);
                ex.seekTo(t, MediaExtractor.SEEK_TO_PREVIOUS_SYNC);
                codec.flush();
                double acc = 0;
                long n = 0;
                boolean inputDone = false;
                int guard = 0;
                while (n < wantSamples * channels && guard++ < 400) {
                    if (!inputDone) {
                        int ii = codec.dequeueInputBuffer(5000);
                        if (ii >= 0) {
                            ByteBuffer ib = codec.getInputBuffer(ii);
                            int size = ib == null ? -1 : ex.readSampleData(ib, 0);
                            if (size < 0) {
                                codec.queueInputBuffer(ii, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                                inputDone = true;
                            } else {
                                codec.queueInputBuffer(ii, 0, size, ex.getSampleTime(), 0);
                                ex.advance();
                            }
                        }
                    }
                    int oi = codec.dequeueOutputBuffer(info, 5000);
                    if (oi == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                        MediaFormat of = codec.getOutputFormat();
                        if (of.containsKey(MediaFormat.KEY_PCM_ENCODING)) pcmEncoding = of.getInteger(MediaFormat.KEY_PCM_ENCODING);
                        if (of.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) channels = of.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
                        continue;
                    }
                    if (oi < 0) continue;
                    ByteBuffer ob = codec.getOutputBuffer(oi);
                    if (ob != null && info.size > 0 && info.presentationTimeUs + 30_000 >= t) {
                        ob.position(info.offset);
                        ob.limit(info.offset + info.size);
                        ob.order(ByteOrder.nativeOrder());
                        if (pcmEncoding == AudioFormat.ENCODING_PCM_FLOAT) {
                            while (ob.remaining() >= 4) {
                                float v = ob.getFloat();
                                acc += v * v;
                                n++;
                            }
                        } else {
                            while (ob.remaining() >= 2) {
                                double v = ob.getShort() / 32768.0;
                                acc += v * v;
                                n++;
                            }
                        }
                    }
                    boolean eos = (info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0;
                    codec.releaseOutputBuffer(oi, false);
                    if (eos) break;
                }
                out[b] = n > 0 ? Math.sqrt(acc / n) : 0;
            }
            return out;
        } catch (Exception e) {
            return null;
        } finally {
            if (codec != null) {
                try {
                    codec.stop();
                } catch (Exception ignored) {
                }
                codec.release();
            }
            ex.release();
        }
    }

    /** Same curve as the desktop version (backend/waveform.py). */
    private static JSONArray normalize(double[] levels) {
        JSONArray a = new JSONArray();
        double[] db = new double[levels.length];
        double[] sorted = new double[levels.length];
        for (int i = 0; i < levels.length; i++) {
            db[i] = 20 * Math.log10(levels[i] + 1e-9);
            sorted[i] = db[i];
        }
        java.util.Arrays.sort(sorted);
        double top = sorted[(int) Math.min(sorted.length - 1, Math.round(0.98 * (sorted.length - 1)))];
        for (double d : db) {
            double v = Math.max(0, Math.min(1, (d - (top - 42.0)) / 42.0));
            v = 0.08 + 0.92 * Math.pow(v, 1.25);
            try {
                a.put(Math.round(v * 1000) / 1000.0);
            } catch (Exception ignored) {
            }
        }
        return a;
    }
}
