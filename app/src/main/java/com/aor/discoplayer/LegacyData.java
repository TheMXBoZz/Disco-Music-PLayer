package com.aor.discoplayer;

import android.content.Context;
import android.content.SharedPreferences;

import java.util.Map;
import java.util.Set;

/**
 * Las versiones anteriores a 1.5 guardaban sus preferencias con otro prefijo.
 * Al actualizar encima de ellas copiamos esos datos (carpetas elegidas, posición
 * de reproducción, etc.) a los nombres actuales una sola vez y borramos los viejos.
 */
final class LegacyData {
    private static final String OLD_PREFIX = "zune_";
    private static final String[] NAMES = {"library", "playback"};
    private static volatile boolean done = false;

    private LegacyData() {}

    static synchronized void migrate(Context ctx) {
        if (done) return;
        done = true;
        Context app = ctx.getApplicationContext();
        for (String name : NAMES) {
            try {
                SharedPreferences oldSp = app.getSharedPreferences(OLD_PREFIX + name, Context.MODE_PRIVATE);
                Map<String, ?> all = oldSp.getAll();
                if (all.isEmpty()) continue;
                SharedPreferences newSp = app.getSharedPreferences("disco_" + name, Context.MODE_PRIVATE);
                SharedPreferences.Editor ed = newSp.edit();
                for (Map.Entry<String, ?> e : all.entrySet()) {
                    String k = e.getKey();
                    if (newSp.contains(k)) continue;
                    Object v = e.getValue();
                    if (v instanceof String) ed.putString(k, (String) v);
                    else if (v instanceof Integer) ed.putInt(k, (Integer) v);
                    else if (v instanceof Long) ed.putLong(k, (Long) v);
                    else if (v instanceof Float) ed.putFloat(k, (Float) v);
                    else if (v instanceof Boolean) ed.putBoolean(k, (Boolean) v);
                    else if (v instanceof Set) {
                        @SuppressWarnings("unchecked") Set<String> s = (Set<String>) v;
                        ed.putStringSet(k, s);
                    }
                }
                if (ed.commit()) app.deleteSharedPreferences(OLD_PREFIX + name);
            } catch (Exception ignored) {
                // si algo falla seguimos con datos nuevos; nunca bloquear el arranque
            }
        }
    }
}
