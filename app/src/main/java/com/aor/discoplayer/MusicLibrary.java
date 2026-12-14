package com.aor.discoplayer;

import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.Context;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.MediaMetadataRetriever;
import android.net.Uri;
import android.os.Build;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.Size;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;

/** Reads every song on the phone from MediaStore, plus individual files the user opened. */
final class MusicLibrary {

    private MusicLibrary() {}

    private static final String PREFS = "disco_library";
    private static final String LOOSE_KEY = "loose_files";

    static JSONArray scan(Context ctx) {
        JSONArray out = new JSONArray();
        ContentResolver cr = ctx.getContentResolver();
        Uri collection = Build.VERSION.SDK_INT >= 29
                ? MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL)
                : MediaStore.Audio.Media.EXTERNAL_CONTENT_URI;
        String selection = MediaStore.Audio.Media.IS_MUSIC + " != 0 AND " + MediaStore.Audio.Media.DURATION + " >= 10000";
        try (Cursor c = cr.query(collection, null, selection, null, null)) {
            if (c != null) {
                int cId = c.getColumnIndex(MediaStore.Audio.Media._ID);
                int cTitle = c.getColumnIndex(MediaStore.Audio.Media.TITLE);
                int cArtist = c.getColumnIndex(MediaStore.Audio.Media.ARTIST);
                int cAlbum = c.getColumnIndex(MediaStore.Audio.Media.ALBUM);
                int cAlbumId = c.getColumnIndex(MediaStore.Audio.Media.ALBUM_ID);
                int cDuration = c.getColumnIndex(MediaStore.Audio.Media.DURATION);
                int cTrack = c.getColumnIndex(MediaStore.Audio.Media.TRACK);
                int cYear = c.getColumnIndex(MediaStore.Audio.Media.YEAR);
                int cData = c.getColumnIndex(MediaStore.Audio.Media.DATA);
                int cModified = c.getColumnIndex(MediaStore.Audio.Media.DATE_MODIFIED);
                int cDisplay = c.getColumnIndex(MediaStore.Audio.Media.DISPLAY_NAME);
                int cRelPath = c.getColumnIndex("relative_path");
                int cAlbumArtist = c.getColumnIndex("album_artist");
                int cGenre = c.getColumnIndex("genre");
                int cMime = c.getColumnIndex(MediaStore.Audio.Media.MIME_TYPE);
                int cBitrate = c.getColumnIndex("bitrate");
                int cRate = c.getColumnIndex("samplerate");
                int cBits = c.getColumnIndex("bits_per_sample");
                while (c.moveToNext()) {
                    try {
                        long id = c.getLong(cId);
                        JSONObject t = new JSONObject();
                        String title = str(c, cTitle);
                        if (title.isEmpty()) title = stripExt(str(c, cDisplay));
                        String artist = cleanUnknown(str(c, cArtist));
                        String album = cleanUnknown(str(c, cAlbum));
                        String folder = str(c, cRelPath);
                        if (folder.isEmpty()) {
                            String data = str(c, cData);
                            int slash = data.lastIndexOf('/');
                            folder = slash > 0 ? data.substring(0, slash) : "Música";
                        }
                        folder = folder.replaceAll("/+$", "");
                        int trackNo = cTrack >= 0 ? c.getInt(cTrack) : 0;
                        t.put("id", "ms_" + id);
                        t.put("path", ContentUris.withAppendedId(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, id).toString());
                        t.put("folder", folder);
                        t.put("title", title);
                        t.put("artist", artist.isEmpty() ? "Artista desconocido" : artist);
                        String albumArtist = cleanUnknown(str(c, cAlbumArtist));
                        t.put("album_artist", albumArtist);
                        t.put("album", album.isEmpty() ? "Álbum desconocido" : album);
                        t.put("album_id", "a_" + (cAlbumId >= 0 ? c.getLong(cAlbumId) : id));
                        t.put("genre", str(c, cGenre));
                        t.put("year", cYear >= 0 && c.getInt(cYear) > 0 ? String.valueOf(c.getInt(cYear)) : "");
                        t.put("track_number", trackNo % 1000);
                        t.put("disc_number", Math.max(1, trackNo / 1000));
                        t.put("duration", (cDuration >= 0 ? c.getLong(cDuration) : 0) / 1000.0);
                        // the file date is part of the key: a changed cover is extracted again
                        long modified = cModified >= 0 ? c.getLong(cModified) : 0;
                        t.put("art", "track/ms_" + id + "@" + modified);
                        t.put("format", formatOf(str(c, cMime), str(c, cDisplay)));
                        t.put("bitrate", cBitrate >= 0 ? c.getLong(cBitrate) : 0);
                        t.put("sample_rate", cRate >= 0 ? c.getInt(cRate) : 0);
                        t.put("bit_depth", cBits >= 0 ? c.getInt(cBits) : 0);
                        t.put("mtime", cModified >= 0 ? c.getLong(cModified) : 0);
                        out.put(t);
                    } catch (Exception ignored) {
                        // a single bad row never breaks the whole library
                    }
                }
            }
        } catch (SecurityException ignored) {
            // no permission yet: return only loose files
        }
        // songs already known to MediaStore are not repeated from custom folders
        java.util.HashSet<String> known = new java.util.HashSet<>();
        for (int i = 0; i < out.length(); i++) {
            JSONObject t = out.optJSONObject(i);
            if (t != null) known.add(dedupeKey(t));
        }
        JSONArray custom = scanCustomFolders(ctx);
        for (int i = 0; i < custom.length(); i++) {
            JSONObject t = custom.optJSONObject(i);
            if (t != null && !known.contains(dedupeKey(t))) out.put(t);
        }
        JSONArray loose = looseFiles(ctx);
        for (int i = 0; i < loose.length(); i++) out.put(loose.opt(i));
        return out;
    }

    static String formatOf(String mime, String name) {
        String m = mime == null ? "" : mime.toLowerCase();
        if (m.contains("mpeg") || m.contains("mp3")) return "MP3";
        if (m.contains("flac")) return "FLAC";
        if (m.contains("opus")) return "OPUS";
        if (m.contains("ogg") || m.contains("vorbis")) return "OGG";
        if (m.contains("wav")) return "WAV";
        if (m.contains("aiff")) return "AIFF";
        if (m.contains("wma") || m.contains("ms-asf")) return "WMA";
        if (m.contains("alac")) return "ALAC";
        if (m.contains("mp4") || m.contains("m4a") || m.contains("aac")) return "AAC";
        if (m.contains("amr")) return "AMR";
        int dot = name == null ? -1 : name.lastIndexOf('.');
        return dot > 0 ? name.substring(dot + 1).toUpperCase() : "";
    }

    /** Exact format of one file for the "now playing" badge (sample rate, bit depth, bitrate). */
    static JSONObject audioInfo(Context ctx, Uri uri) {
        JSONObject o = new JSONObject();
        android.media.MediaExtractor ex = new android.media.MediaExtractor();
        try {
            ex.setDataSource(ctx, uri, null);
            for (int i = 0; i < ex.getTrackCount(); i++) {
                android.media.MediaFormat f = ex.getTrackFormat(i);
                String mime = f.getString(android.media.MediaFormat.KEY_MIME);
                if (mime == null || !mime.startsWith("audio/")) continue;
                String fmt = formatOf(mime, uri.getLastPathSegment());
                if ("audio/raw".equals(mime)) fmt = "WAV";
                o.put("format", fmt);
                if (f.containsKey(android.media.MediaFormat.KEY_SAMPLE_RATE)) o.put("sample_rate", f.getInteger(android.media.MediaFormat.KEY_SAMPLE_RATE));
                if (f.containsKey(android.media.MediaFormat.KEY_CHANNEL_COUNT)) o.put("channels", f.getInteger(android.media.MediaFormat.KEY_CHANNEL_COUNT));
                if (f.containsKey(android.media.MediaFormat.KEY_BIT_RATE)) o.put("bitrate", f.getInteger(android.media.MediaFormat.KEY_BIT_RATE));
                int bits = 0;
                if (f.containsKey("bits-per-sample")) bits = f.getInteger("bits-per-sample");
                if (bits == 0 && f.containsKey(android.media.MediaFormat.KEY_PCM_ENCODING)) {
                    int enc = f.getInteger(android.media.MediaFormat.KEY_PCM_ENCODING);
                    bits = enc == android.media.AudioFormat.ENCODING_PCM_FLOAT ? 32
                            : enc == android.media.AudioFormat.ENCODING_PCM_24BIT_PACKED ? 24
                            : enc == android.media.AudioFormat.ENCODING_PCM_32BIT ? 32 : 16;
                }
                if (bits == 0 && ("FLAC".equals(fmt) || "WAV".equals(fmt) || "ALAC".equals(fmt) || "AIFF".equals(fmt))) bits = 16;
                if (bits > 0) o.put("bit_depth", bits);
                break;
            }
        } catch (Exception ignored) {
        } finally {
            ex.release();
        }
        if (o.optInt("bitrate", 0) == 0) {
            MediaMetadataRetriever mmr = new MediaMetadataRetriever();
            try {
                mmr.setDataSource(ctx, uri);
                String br = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_BITRATE);
                if (br != null) o.put("bitrate", Long.parseLong(br));
            } catch (Exception ignored) {
            } finally {
                try {
                    mmr.release();
                } catch (Exception ignored) {
                }
            }
        }
        try {
            o.put("ok", true);
        } catch (JSONException ignored) {
        }
        return o;
    }

    private static String dedupeKey(JSONObject t) {
        return t.optString("title").trim().toLowerCase() + "|" + Math.round(t.optDouble("duration", 0));
    }

    // ---------------------------------------------------------------- custom folders (SAF trees)
    private static final String FOLDERS_KEY = "custom_folders";
    private static final String[] AUDIO_EXT = {".mp3", ".m4a", ".aac", ".flac", ".ogg", ".opus", ".wav", ".wma", ".mka", ".mp4", ".3gp", ".amr", ".aif", ".aiff"};

    static JSONArray customFolders(Context ctx) {
        try {
            return new JSONArray(ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(FOLDERS_KEY, "[]"));
        } catch (JSONException e) {
            return new JSONArray();
        }
    }

    static String addFolder(Context ctx, Uri tree) throws JSONException {
        String docId = DocumentsContract.getTreeDocumentId(tree);
        Uri docUri = DocumentsContract.buildDocumentUriUsingTree(tree, docId);
        String name = docId;
        try (Cursor c = ctx.getContentResolver().query(docUri, new String[]{DocumentsContract.Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst() && c.getString(0) != null) name = c.getString(0);
        } catch (Exception ignored) {
        }
        JSONArray list = customFolders(ctx);
        JSONArray next = new JSONArray();
        for (int i = 0; i < list.length(); i++) {
            JSONObject o = list.optJSONObject(i);
            if (o != null && !tree.toString().equals(o.optString("uri"))) next.put(o);
        }
        JSONObject f = new JSONObject();
        f.put("uri", tree.toString());
        f.put("name", name);
        next.put(f);
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(FOLDERS_KEY, next.toString()).apply();
        return name;
    }

    static void removeFolder(Context ctx, String treeUri) {
        JSONArray list = customFolders(ctx);
        JSONArray next = new JSONArray();
        for (int i = 0; i < list.length(); i++) {
            JSONObject o = list.optJSONObject(i);
            if (o != null && !treeUri.equals(o.optString("uri"))) next.put(o);
        }
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(FOLDERS_KEY, next.toString()).apply();
        try {
            ctx.getContentResolver().releasePersistableUriPermission(Uri.parse(treeUri), android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION);
        } catch (Exception ignored) {
        }
    }

    private static File treeMetaFile(Context ctx) {
        return new File(ctx.getFilesDir(), "tree_meta.json");
    }

    private static JSONObject loadTreeMeta(Context ctx) {
        byte[] b = readAll(treeMetaFile(ctx));
        try {
            return b == null ? new JSONObject() : new JSONObject(new String(b, "UTF-8"));
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    static Uri treeTrackUri(Context ctx, String trackId) {
        JSONObject meta = loadTreeMeta(ctx);
        java.util.Iterator<String> it = meta.keys();
        while (it.hasNext()) {
            String k = it.next();
            JSONObject t = meta.optJSONObject(k);
            if (t != null && trackId.equals(t.optString("id"))) return Uri.parse(k);
        }
        return null;
    }

    private static JSONArray scanCustomFolders(Context ctx) {
        JSONArray out = new JSONArray();
        JSONArray folders = customFolders(ctx);
        if (folders.length() == 0) return out;
        JSONObject oldMeta = loadTreeMeta(ctx);
        JSONObject newMeta = new JSONObject();
        for (int i = 0; i < folders.length(); i++) {
            JSONObject f = folders.optJSONObject(i);
            if (f == null) continue;
            try {
                Uri tree = Uri.parse(f.optString("uri"));
                String rootId = DocumentsContract.getTreeDocumentId(tree);
                walk(ctx, tree, rootId, f.optString("name", "Carpeta"), 0, oldMeta, newMeta, out);
            } catch (Exception ignored) {
                // folder deleted or permission revoked: skip it
            }
        }
        try (FileOutputStream fos = new FileOutputStream(treeMetaFile(ctx))) {
            fos.write(newMeta.toString().getBytes("UTF-8"));
        } catch (Exception ignored) {
        }
        return out;
    }

    private static void walk(Context ctx, Uri tree, String parentId, String folderLabel, int depth,
                             JSONObject oldMeta, JSONObject newMeta, JSONArray out) {
        if (depth > 8) return;
        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, parentId);
        String[] cols = {DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.COLUMN_LAST_MODIFIED,
                DocumentsContract.Document.COLUMN_SIZE};
        java.util.List<String[]> dirs = new java.util.ArrayList<>();
        try (Cursor c = ctx.getContentResolver().query(children, cols, null, null, null)) {
            if (c == null) return;
            while (c.moveToNext()) {
                String id = c.getString(0);
                String name = c.getString(1) == null ? "" : c.getString(1);
                String mime = c.getString(2) == null ? "" : c.getString(2);
                long modified = c.isNull(3) ? 0 : c.getLong(3);
                if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) {
                    if (!name.startsWith(".")) dirs.add(new String[]{id, name});
                    continue;
                }
                if (!isAudio(name, mime)) continue;
                Uri doc = DocumentsContract.buildDocumentUriUsingTree(tree, id);
                String key = doc.toString();
                JSONObject cached = oldMeta.optJSONObject(key);
                JSONObject t;
                if (cached != null && cached.optLong("_modified") == modified) {
                    t = cached;
                } else {
                    t = readTags(ctx, doc, name);
                    if (t == null || t.optDouble("duration", 0) < 10) continue;
                    try {
                        t.put("_modified", modified);
                    } catch (JSONException ignored) {
                    }
                }
                try {
                    t.put("folder", folderLabel);
                    t.put("art", "tree/" + t.optString("id") + "@" + modified);
                    // No "album artist" tag: songs "feat." someone split one album in several.
                    // Same album name inside the same folder = same album.
                    String albumArtist = t.optString("album_artist", "");
                    String album = t.optString("album", "");
                    String albumKey = albumArtist.isEmpty()
                            ? "dir|" + folderLabel + "|" + album
                            : albumArtist + "|" + album;
                    t.put("album_id", "tr_album_" + sha1(albumKey.toLowerCase()));
                    newMeta.put(key, t);
                } catch (JSONException ignored) {
                }
                out.put(t);
            }
        } catch (Exception ignored) {
        }
        for (String[] d : dirs) walk(ctx, tree, d[0], folderLabel + "/" + d[1], depth + 1, oldMeta, newMeta, out);
    }

    private static boolean isAudio(String name, String mime) {
        if (mime.startsWith("audio/")) return true;
        String low = name.toLowerCase();
        for (String e : AUDIO_EXT) if (low.endsWith(e)) return true;
        return false;
    }

    private static JSONObject readTags(Context ctx, Uri uri, String display) {
        JSONObject t = new JSONObject();
        MediaMetadataRetriever mmr = new MediaMetadataRetriever();
        try {
            mmr.setDataSource(ctx, uri);
            String title = firstNonEmpty(mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_TITLE), stripExt(display));
            String artist = firstNonEmpty(mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ARTIST), "Artista desconocido");
            String album = firstNonEmpty(mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ALBUM), "Álbum desconocido");
            String d = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION);
            String trackNo = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_CD_TRACK_NUMBER);
            String id = "tr_" + sha1(uri.toString()); // 32-bit hashCode could collide
            t.put("id", id);
            t.put("path", uri.toString());
            t.put("title", title);
            t.put("artist", artist);
            t.put("album_artist", firstNonEmpty(mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ALBUMARTIST), ""));
            t.put("album", album);
            t.put("album_id", "tr_album_" + Integer.toHexString((artist + "|" + album).toLowerCase().hashCode()));
            t.put("genre", firstNonEmpty(mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_GENRE), ""));
            t.put("year", firstNonEmpty(mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_YEAR), ""));
            int tn = 0;
            try {
                if (trackNo != null) tn = Integer.parseInt(trackNo.split("/")[0].trim());
            } catch (Exception ignored) {
            }
            t.put("track_number", tn);
            t.put("disc_number", 1);
            t.put("duration", d == null ? 0 : Long.parseLong(d) / 1000.0);
            t.put("art", "tree/" + id);
            t.put("format", formatOf("", display));
            t.put("mtime", System.currentTimeMillis() / 1000);
            return t;
        } catch (Exception e) {
            return null;
        } finally {
            try {
                mmr.release();
            } catch (Exception ignored) {
            }
        }
    }

    private static String str(Cursor c, int idx) {
        if (idx < 0) return "";
        String s = c.getString(idx);
        return s == null ? "" : s.trim();
    }

    private static String cleanUnknown(String s) {
        return "<unknown>".equalsIgnoreCase(s) ? "" : s;
    }

    private static String stripExt(String s) {
        int dot = s.lastIndexOf('.');
        return dot > 0 ? s.substring(0, dot) : s;
    }

    // ---------------------------------------------------------------- loose files (SAF)
    static JSONArray looseFiles(Context ctx) {
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        try {
            return new JSONArray(sp.getString(LOOSE_KEY, "[]"));
        } catch (JSONException e) {
            return new JSONArray();
        }
    }

    /** Reads tags of a file picked with the system picker and remembers it. Returns the track. */
    static JSONObject addLooseFile(Context ctx, Uri uri) {
        JSONObject t = new JSONObject();
        try {
            String id = "doc_" + sha1(uri.toString()); // 32-bit hashCode could collide
            String display = "";
            try (Cursor c = ctx.getContentResolver().query(uri, null, null, null, null)) {
                if (c != null && c.moveToFirst()) {
                    int i = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                    if (i >= 0 && c.getString(i) != null) display = c.getString(i);
                }
            }
            String title = stripExt(display), artist = "", album = "", genre = "", year = "";
            double duration = 0;
            MediaMetadataRetriever mmr = new MediaMetadataRetriever();
            try {
                mmr.setDataSource(ctx, uri);
                title = firstNonEmpty(mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_TITLE), title);
                artist = firstNonEmpty(mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ARTIST), "");
                album = firstNonEmpty(mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ALBUM), "");
                genre = firstNonEmpty(mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_GENRE), "");
                year = firstNonEmpty(mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_YEAR), "");
                String d = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION);
                if (d != null) duration = Long.parseLong(d) / 1000.0;
            } catch (Exception ignored) {
            } finally {
                try {
                    mmr.release();
                } catch (Exception ignored) {
                }
            }
            t.put("id", id);
            t.put("path", uri.toString());
            t.put("folder", "Archivos abiertos");
            t.put("title", title.isEmpty() ? "Pista" : title);
            t.put("artist", artist.isEmpty() ? "Artista desconocido" : artist);
            t.put("album_artist", "");
            t.put("album", album.isEmpty() ? "Archivos abiertos" : album);
            t.put("album_id", "doc_album_" + Integer.toHexString((artist + "|" + album).hashCode()));
            t.put("genre", genre);
            t.put("year", year);
            t.put("track_number", 0);
            t.put("disc_number", 1);
            t.put("duration", duration);
            t.put("art", "doc/" + id);
            t.put("format", formatOf("", display));
            t.put("mtime", System.currentTimeMillis() / 1000);

            JSONArray loose = looseFiles(ctx);
            JSONArray next = new JSONArray();
            next.put(t);
            for (int i = 0; i < loose.length() && next.length() < 500; i++) {
                JSONObject o = loose.optJSONObject(i);
                // same file opened again (also entries saved with the old id format): keep one
                if (o != null && !id.equals(o.optString("id")) && !uri.toString().equals(o.optString("path"))) next.put(o);
            }
            ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(LOOSE_KEY, next.toString()).apply();
        } catch (JSONException ignored) {
        }
        return t;
    }

    static Uri looseUri(Context ctx, String docId) {
        JSONArray loose = looseFiles(ctx);
        for (int i = 0; i < loose.length(); i++) {
            JSONObject o = loose.optJSONObject(i);
            if (o != null && docId.equals(o.optString("id"))) return Uri.parse(o.optString("path"));
        }
        return null;
    }

    static String sha1(String text) {
        try {
            java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-1");
            byte[] d = md.digest(text.getBytes(java.nio.charset.StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < 8; i++) sb.append(String.format("%02x", d[i]));
            return sb.toString();
        } catch (Exception e) {
            return Integer.toHexString(text.hashCode());
        }
    }

    private static String firstNonEmpty(String a, String b) {
        return a != null && !a.trim().isEmpty() ? a.trim() : b;
    }

    // ---------------------------------------------------------------- album art
    /** JPEG bytes of the artwork for "track/ms_123" or "doc/doc_abc", cached on disk; null if none. */
    private static final java.util.concurrent.ConcurrentHashMap<String, Object> ART_LOCKS = new java.util.concurrent.ConcurrentHashMap<>();

    /**
     * Artwork for one song, cached as JPEG. One request per key at a time and the cache file
     * is swapped in whole, so a cover is never read half-written. A failure caused by the
     * phone being busy (exception / low memory) is NOT remembered: only "this file has no
     * picture" is, so covers no longer disappear until the app restarts.
     */
    private static final long MISS_TTL_MS = 3L * 24 * 3600 * 1000;

    /** Cached JPEG of a song's cover (may not exist yet). */
    static File artFile(Context ctx, String key) {
        return new File(new File(ctx.getCacheDir(), "art"), key.replaceAll("[^A-Za-z0-9_.-]", "_") + ".jpg");
    }

    /** "track/ms_123@1700000000" -> "track/ms_123" (drops the version part of the key). */
    private static String stripVersion(String s) {
        int at = s.indexOf('@');
        return at >= 0 ? s.substring(0, at) : s;
    }

    static byte[] artwork(Context ctx, String key) {
        File dir = new File(ctx.getCacheDir(), "art");
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
        String safe = key.replaceAll("[^A-Za-z0-9_.-]", "_");
        File hit = new File(dir, safe + ".jpg");
        File miss = new File(dir, safe + ".none");
        if (hit.length() > 0) return readAll(hit);
        // "no picture" is not remembered forever: the system thumbnail may appear later
        if (miss.exists()) {
            if (System.currentTimeMillis() - miss.lastModified() < MISS_TTL_MS) return null;
            //noinspection ResultOfMethodCallIgnored
            miss.delete();
        }
        Object lock = ART_LOCKS.computeIfAbsent(safe, k -> new Object());
        synchronized (lock) {
            try {
                if (hit.length() > 0) return readAll(hit);
                if (miss.exists()) return null;
                Bitmap bmp = null;
                key = stripVersion(key);
                boolean clean = true;
                try {
                    if (key.startsWith("track/ms_")) {
                        long id = Long.parseLong(key.substring("track/ms_".length()));
                        Uri uri = ContentUris.withAppendedId(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, id);
                        if (Build.VERSION.SDK_INT >= 29) {
                            try {
                                bmp = ctx.getContentResolver().loadThumbnail(uri, new Size(600, 600), null);
                            } catch (java.io.FileNotFoundException ignored) {
                                // no thumbnail: try the embedded picture below
                            } catch (Exception e) {
                                clean = false;
                            }
                        }
                        if (bmp == null) bmp = embedded(ctx, uri);
                    } else if (key.startsWith("doc/")) {
                        Uri uri = looseUri(ctx, key.substring(4));
                        if (uri != null) bmp = embedded(ctx, uri);
                        else clean = false;
                    } else if (key.startsWith("tree/")) {
                        Uri uri = treeTrackUri(ctx, key.substring(5));
                        if (uri != null) bmp = embedded(ctx, uri);
                        else clean = false;
                    }
                } catch (Throwable t) {
                    clean = false;
                }
                if (bmp == null) {
                    if (clean && !EMBEDDED_FAILED.get()) {
                        try {
                            //noinspection ResultOfMethodCallIgnored
                            miss.createNewFile();
                        } catch (Exception ignored) {
                        }
                    }
                    EMBEDDED_FAILED.set(false);
                    return null;
                }
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                bmp.compress(Bitmap.CompressFormat.JPEG, 88, bos);
                bmp.recycle();
                byte[] bytes = bos.toByteArray();
                File tmp = new File(dir, safe + ".tmp");
                try (FileOutputStream fos = new FileOutputStream(tmp)) {
                    fos.write(bytes);
                } catch (Exception ignored) {
                }
                //noinspection ResultOfMethodCallIgnored
                tmp.renameTo(hit);
                return bytes;
            } finally {
                ART_LOCKS.remove(safe);
            }
        }
    }

    /** Set when reading the embedded picture failed for a reason other than "there is none". */
    private static final ThreadLocal<Boolean> EMBEDDED_FAILED = ThreadLocal.withInitial(() -> false);

    private static Bitmap embedded(Context ctx, Uri uri) {
        MediaMetadataRetriever mmr = new MediaMetadataRetriever();
        try {
            mmr.setDataSource(ctx, uri);
            byte[] pic = mmr.getEmbeddedPicture();
            if (pic == null) return null;
            BitmapFactory.Options o = new BitmapFactory.Options();
            o.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(pic, 0, pic.length, o);
            int sample = 1;
            while (o.outWidth / (sample * 2) >= 600) sample *= 2;
            BitmapFactory.Options o2 = new BitmapFactory.Options();
            o2.inSampleSize = sample;
            Bitmap b = BitmapFactory.decodeByteArray(pic, 0, pic.length, o2);
            if (b == null) EMBEDDED_FAILED.set(true);
            return b;
        } catch (Throwable e) {
            EMBEDDED_FAILED.set(true);
            return null;
        } finally {
            try {
                mmr.release();
            } catch (Exception ignored) {
            }
        }
    }

    static byte[] readAll(File f) {
        try (InputStream in = new java.io.FileInputStream(f)) {
            return readAll(in);
        } catch (Exception e) {
            return null;
        }
    }

    static byte[] readAll(InputStream in) throws java.io.IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[16384];
        int n;
        while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
        return bos.toByteArray();
    }
}
