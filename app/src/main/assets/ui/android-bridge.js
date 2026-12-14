/*
 * Disco Music Player — Android backend.
 *
 * Implements the same API as the Python desktop backend (backend/api.py) on top of the
 * native bridge window.DiscoAndroid, and exposes it as window.pywebview.api so app.js
 * runs unchanged. Playback, the queue that plays in the background, DSP and the music
 * library are native; library state, favorites, pins, history and settings live here.
 */
(function () {
  "use strict";
  const N = window.DiscoAndroid;
  if (!N) return;

  document.documentElement.classList.add("platform-android");
  window.DISCO_MOBILE = true; // app.js: lighter tick / spectrum polling on phones
  const P = window.DISCO_PRESETS;

  // ------------------------------------------------------------------ helpers
  const parse = (s, fallback) => {
    try {
      return s ? JSON.parse(s) : fallback;
    } catch (e) {
      return fallback;
    }
  };
  // Lyrics used to live in localStorage next to the settings. That space is small (~5 MB):
  // once it filled up, favourites / settings / the queue silently stopped being saved.
  // Lyrics now go to files on the phone (native), and old ones are moved out.
  function moveLyricsOut() {
    let moved = 0;
    try {
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith("lyr_")) keys.push(k);
      }
      keys.forEach((k) => {
        const v = localStorage.getItem(k);
        if (v && N.lyricsSet && N.lyricsSet(k.slice(4), v)) {
          localStorage.removeItem(k);
          moved++;
        }
      });
    } catch (e) {
      /* ignore */
    }
    return moved;
  }
  const store = {
    get(key, fallback) {
      try {
        const v = localStorage.getItem(key);
        return v ? JSON.parse(v) : fallback;
      } catch (e) {
        return fallback;
      }
    },
    set(key, value) {
      const text = JSON.stringify(value);
      try {
        localStorage.setItem(key, text);
        return true;
      } catch (e) {
        // full: free the space taken by old lyrics and try once more
        moveLyricsOut();
        try {
          localStorage.setItem(key, text);
          return true;
        } catch (e2) {
          console.error("No se pudo guardar", key, e2);
          return false;
        }
      }
    },
  };
  moveLyricsOut();
  const foldText = (str) =>
    String(str || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const lower = (s) => String(s || "").toLocaleLowerCase();

  // async native calls: window.__discoEvent("callback", {id, result})
  let cbSeq = 0;
  const pending = new Map();
  
  function nativeAsync(starter) {
    return new Promise((resolve) => {
      const id = `cb${++cbSeq}`;
      pending.set(id, resolve);
      try {
        starter(id);
      } catch (e) {
        pending.delete(id);
        resolve({ ok: false, error: String(e) });
      }
    });
  }

  const listeners = { service_ready: [], service_lost: [], permission: [], visible: [] };
  window.__discoEvent = function (name, payload) {
    if (name === "callback" && payload && pending.has(payload.id)) {
      const resolve = pending.get(payload.id);
      pending.delete(payload.id);
      resolve(payload.result);
      return;
    }
    (listeners[name] || []).forEach((fn) => {
      try {
        fn(payload);
      } catch (e) {
        console.error(e);
      }
    });
  };

  // Android back button: go back to "reproduciendo" before leaving the app
  window.__discoBack = function () {
    const modal = document.querySelector(".modal-backdrop:not(.hidden)");
    if (modal) {
      modal.classList.add("hidden");
      return true;
    }
    const open = document.querySelector(".popover:not(.hidden)");
    if (open) {
      document.querySelectorAll(".popover").forEach((p) => p.classList.add("hidden"));
      return true;
    }
    const active = document.querySelector(".nav-item.active");
    if (active && active.dataset.view !== "now-playing") {
      const np = document.querySelector('.nav-item[data-view="now-playing"]');
      if (np) np.click();
      return true;
    }
    return false;
  };

  const NO_ART =
    "data:image/svg+xml;utf8," +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2a1630"/><stop offset="1" stop-color="#120b18"/></linearGradient></defs><rect width="64" height="64" fill="url(#g)"/><circle cx="32" cy="32" r="17" fill="none" stroke="#ffffff55" stroke-width="2.4"/><circle cx="32" cy="32" r="4.5" fill="#ffffff66"/></svg>'
    );

  // Replace broken artwork everywhere (songs without embedded art return 404)
  document.addEventListener(
    "error",
    (e) => {
      const el = e.target;
      if (!el || el.tagName !== "IMG" || el.id === "np-cover-img" || el.id === "mini-cover") return;
      // list thumbnails: app.js retries once; after that show the neutral disc
      if (el.dataset.retried && !el.dataset.discoBroken) {
        el.dataset.discoBroken = "1";
        el.src = NO_ART;
      }
    },
    true
  );

  // ------------------------------------------------------------------ config
  // Versiones anteriores a 1.5 guardaban todo con otro prefijo: se copia una vez al actualizar.
  const LEGACY = "zune_";
  try {
    for (const name of ["config", "queue"]) {
      const old = localStorage.getItem(LEGACY + name);
      if (old !== null && localStorage.getItem("disco_" + name) === null) localStorage.setItem("disco_" + name, old);
      if (old !== null) localStorage.removeItem(LEGACY + name);
    }
  } catch (e) {}
  const config = Object.assign(clone(P.default_config), store.get("disco_config", {}));
  config.cover_overrides = config.cover_overrides || {};
  for (const k of ["theme", "eq_preset"]) {
    if (typeof config[k] === "string" && config[k].indexOf(LEGACY) === 0) config[k] = "disco_" + config[k].slice(LEGACY.length);
  }
  let saveTimer = null;
  function saveConfig() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => store.set("disco_config", config), 150);
  }
  function setCfg(patch) {
    Object.assign(config, patch);
    saveConfig();
  }

  // ------------------------------------------------------------------ library
  let rawTracks = [];
  let tracks = []; // enabled, sorted
  let trackMap = new Map();
  let enabledIds = new Set(); // songs outside hidden folders
  const scanStatus = { scanning: false, scanned: 0, total: 0 };
  let scanJustFinished = false;

  const sortKey = (t) => [lower(t.artist), lower(t.album), t.disc_number || 1, t.track_number || 0, lower(t.title)];
  function cmpTracks(a, b) {
    const ka = sortKey(a);
    const kb = sortKey(b);
    for (let i = 0; i < ka.length; i++) {
      if (ka[i] < kb[i]) return -1;
      if (ka[i] > kb[i]) return 1;
    }
    return 0;
  }

  function setLibrary(list) {
    rawTracks = Array.isArray(list) ? list : [];
    const disabled = config.disabled_folders || [];
    const isDisabled = (f) => disabled.some((d) => f === d || String(f).startsWith(d + "/"));
    tracks = rawTracks.filter((t) => !isDisabled(t.folder)).sort(cmpTracks);
    trackMap = new Map(rawTracks.map((t) => [t.id, t]));
    enabledIds = new Set(tracks.map((t) => t.id));
  }
  // a song can be queued / played only if its folder is not hidden
  const playable = (id) => trackMap.has(id) && enabledIds.has(id);

  async function scanLibrary() {
    scanStatus.scanning = true;
    const res = await nativeAsync((id) => N.getLibraryAsync(id));
    scanStatus.scanning = false;
    if (Array.isArray(res)) {
      setLibrary(res);
      scanStatus.scanned = scanStatus.total = res.length;
      adoptPlaybackMemory();
      // songs of hidden / deleted folders leave the queue
      if (serviceReady && lastNative.count) syncNativeQueue();
    }
    scanJustFinished = true;
    return res;
  }

  function coverFileFor(t) {
    if (!t) return "";
    return config.cover_overrides[`track:${t.id}`] || config.cover_overrides[`album:${t.album_id}`] || "";
  }
  function coverUrl(t) {
    if (!t) return "";
    const file = coverFileFor(t);
    if (file) return `/covers/${encodeURIComponent(file)}`;
    return t.art ? `/art/${t.art}` : "";
  }
  function decorate(t) {
    if (!t) return null;
    const out = Object.assign({}, t);
    out.cover_url = coverUrl(t);
    out.cover_path = out.cover_url;
    out.user_cover = Boolean(config.cover_overrides[`track:${t.id}`]);
    out.is_favorite = (config.favorites || []).includes(t.id);
    return out;
  }

  // without accents / case: "cancion" finds "Canción"
  function matches(t, words) {
    const hay = foldText([t.title, t.artist, t.album_artist, t.album, t.genre, t.year, t.folder].join(" "));
    return words.every((w) => hay.includes(w));
  }
  function getTracks(query) {
    const words = foldText(query).split(/\s+/).filter(Boolean);
    return (words.length ? tracks.filter((t) => matches(t, words)) : tracks).map(decorate);
  }
  function getAlbums(query, decorated) {
    const groups = new Map();
    for (const t of decorated || getTracks(query)) {
      if (!groups.has(t.album_id)) groups.set(t.album_id, []);
      groups.get(t.album_id).push(t);
    }
    const out = [];
    groups.forEach((items, id) => {
      // album order: disc, track number, title (artist-first order scrambled "feat." albums)
      items.sort(
        (a, b) =>
          (a.disc_number || 1) - (b.disc_number || 1) ||
          (a.track_number || 0) - (b.track_number || 0) ||
          lower(a.title).localeCompare(lower(b.title))
      );
      const counts = new Map();
      items.forEach((t) => {
        const k = t.album_artist || t.artist;
        counts.set(k, (counts.get(k) || 0) + 1);
      });
      let top = "";
      let topN = 0;
      counts.forEach((n, k) => {
        if (n > topN) {
          top = k;
          topN = n;
        }
      });
      const artist = counts.size === 1 || topN * 2 >= items.length ? top : "Varios artistas";
      const withCover = items.find((t) => t.cover_url) || items[0];
      out.push({
        album_id: id,
        album: items[0].album,
        artist,
        year: (items.find((t) => t.year) || {}).year || "",
        genre: items[0].genre,
        cover_path: withCover.cover_url,
        cover_url: withCover.cover_url,
        track_count: items.length,
        total_duration: items.reduce((acc, t) => acc + Number(t.duration || 0), 0),
        track_ids: items.map((t) => t.id),
      });
    });
    return out.sort((x, y) => lower(x.artist).localeCompare(lower(y.artist)) || lower(x.album).localeCompare(lower(y.album)));
  }
  function folderName(f) {
    const parts = String(f || "").split("/").filter(Boolean);
    return parts.length ? parts[parts.length - 1] : f || "Música";
  }
  function getFoldersStatus() {
    const disabled = new Set(config.disabled_folders || []);
    const custom = parse(N.customFolders(), []);
    const customNames = new Set(custom.map((c) => c.name));
    const roots = custom.map((c) => ({
      path: c.uri,
      name: c.name,
      label: c.name,
      enabled: !disabled.has(c.name),
      exists: true,
      removable: true,
      track_count: rawTracks.filter((t) => t.folder === c.name || String(t.folder).startsWith(c.name + "/")).length,
    }));
    const counts = new Map();
    rawTracks.forEach((t) => {
      const top = String(t.folder).split("/")[0];
      if (customNames.has(top)) return;
      counts.set(t.folder, (counts.get(t.folder) || 0) + 1);
    });
    const auto = [...counts.entries()]
      .sort((a, b) => lower(a[0]).localeCompare(lower(b[0])))
      .map(([f, n]) => ({ path: f, name: folderName(f), enabled: !disabled.has(f), exists: true, removable: false, track_count: n }));
    return roots.concat(auto);
  }
  function getFolderTree() {
    const map = new Map();
    tracks.forEach((t) => {
      if (!map.has(t.folder)) map.set(t.folder, { folder: t.folder, name: folderName(t.folder), track_count: 0, cover_url: coverUrl(t), cover_path: "" });
      map.get(t.folder).track_count += 1;
    });
    return [...map.values()].sort((a, b) => lower(a.folder).localeCompare(lower(b.folder)));
  }
  function resolvedHistory() {
    return (config.history || []).filter((id) => trackMap.has(id)).slice(0, 12).map((id) => decorate(trackMap.get(id)));
  }
  function resolvedPins() {
    const albums = new Map(getAlbums("").map((a) => [a.album_id, a]));
    const out = [];
    (config.pins || []).forEach((p) => {
      if (p.type === "album" && albums.has(p.id)) out.push({ type: "album", item: albums.get(p.id) });
      else if (p.type === "track" && trackMap.has(p.id)) out.push({ type: "track", item: decorate(trackMap.get(p.id)) });
    });
    return out;
  }

  // ------------------------------------------------------------------ dynamic palette (album colours)
  let dynamicPalette = null;
  let paletteFor = null;
  function hex(c) {
    return "#" + c.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
  }
  function refreshPalette() {
    const t = currentId ? trackMap.get(currentId) : null;
    const url = coverUrl(t);
    if (!url || url === paletteFor) return;
    paletteFor = url;
    const img = new Image();
    img.onload = () => {
      try {
        const c = document.createElement("canvas");
        c.width = c.height = 32;
        const ctx = c.getContext("2d");
        ctx.drawImage(img, 0, 0, 32, 32);
        const px = ctx.getImageData(0, 0, 32, 32).data;
        const buckets = new Map();
        for (let i = 0; i < px.length; i += 4) {
          const r = px[i], g = px[i + 1], b = px[i + 2];
          const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
          const sat = mx ? (mx - mn) / mx : 0;
          const val = mx / 255;
          if (val < 0.18 || sat < 0.25) continue;
          const key = `${r >> 5},${g >> 5},${b >> 5}`;
          const e = buckets.get(key) || { n: 0, r: 0, g: 0, b: 0, score: 0 };
          e.n++; e.r += r; e.g += g; e.b += b; e.score += sat * val;
          buckets.set(key, e);
        }
        const top = [...buckets.values()].sort((a, b) => b.score - a.score).slice(0, 3).map((e) => {
          let rgb = [e.r / e.n, e.g / e.n, e.b / e.n];
          const m = Math.max(...rgb);
          if (m < 150) rgb = rgb.map((v) => (v * 150) / Math.max(1, m));
          return rgb;
        });
        if (!top.length) return;
        while (top.length < 3) top.push(top[0].map((v, i) => v + [45, -20, 65][i]));
        dynamicPalette = {
          primary: hex(top[0]),
          secondary: hex(top[1]),
          tertiary: hex(top[2]),
          glow: `rgba(${top[0].map(Math.round).join(", ")}, 0.36)`,
        };
        bump();
      } catch (e) {
        /* tainted canvas or decode failure: keep current palette */
      }
    };
    img.src = url;
  }

  // ------------------------------------------------------------------ queue + playback state
  const savedQueue = store.get("disco_queue", { ids: [], index: -1 });
  let queue = Array.isArray(savedQueue.ids) ? [...new Set(savedQueue.ids)] : [];
  let qIndex = Number.isInteger(savedQueue.index) ? Math.min(savedQueue.index, queue.length - 1) : -1;
  // original order while shuffle is on; saved too, so shuffle can be turned off after reopening
  let unshuffled = Array.isArray(savedQueue.unshuffled) && config.shuffle ? savedQueue.unshuffled : null;
  let queueVersion = 1;
  let currentId = config.last_track_id || null;
  let resumePending = config.resume_playback !== false && config.resume && config.resume.track_id === currentId ? Number(config.resume.position || 0) : null;
  let serviceReady = false;
  let pendingError = null;
  let lastNative = { playing: false, position: 0, duration: 0, count: 0, index: -1, media_id: null };

  function bump() {
    queueVersion += 1;
  }
  let qSaveTimer = null;
  function saveQueue() {
    clearTimeout(qSaveTimer);
    qSaveTimer = setTimeout(
      () =>
        store.set("disco_queue", {
          ids: queue.slice(0, 5000),
          index: qIndex,
          unshuffled: unshuffled ? unshuffled.slice(0, 5000) : null,
        }),
      300
    );
  }

  function nativeItem(id) {
    const t = trackMap.get(id);
    if (!t) return null;
    // "art" lets the service put the album cover on the notification / lock screen
    return { id: t.id, uri: t.path, title: t.title, artist: t.artist, album: t.album, cover_file: coverFileFor(t), art: t.art || "" };
  }
  function nativeItems() {
    // keep queue and native list identical: drop songs that no longer exist or whose folder is hidden
    const before = queue[qIndex];
    queue = queue.filter((id) => playable(id) || (id === before && trackMap.has(id)));
    qIndex = before ? queue.indexOf(before) : Math.min(qIndex, queue.length - 1);
    if (unshuffled) {
      const inQueue = new Set(queue);
      unshuffled = unshuffled.filter((id) => inQueue.has(id));
    }
    return queue.map(nativeItem);
  }
  function native(call) {
    try {
      return parse(call(), { ok: false });
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }
  function syncNativeQueue() {
    if (!serviceReady || !lastNative.count) return;
    const items = nativeItems();
    if (qIndex < 0 || !items.length) return;
    native(() => N.syncQueue(JSON.stringify(items), qIndex));
  }
  function startNative(index, positionSec, play) {
    const wanted = queue[index];
    const items = nativeItems(); // may drop songs: find the wanted one again
    if (!items.length) return { ok: false, error: "La cola está vacía." };
    const at = wanted ? queue.indexOf(wanted) : -1;
    if (at >= 0) qIndex = at;
    const st = native(() => N.setQueue(JSON.stringify(items), Math.max(0, qIndex), positionSec || 0, play !== false));
    if (st.ok === false) return st;
    applyNativeState(st);
    return { ok: true };
  }

  function recordHistory(id) {
    const h = (config.history || []).filter((x) => x !== id);
    h.unshift(id);
    setCfg({ history: h.slice(0, 50), last_track_id: id });
  }
  function commitCurrent(id) {
    if (currentId !== id) {
      currentId = id;
      recordHistory(id);
      refreshPalette();
    }
    resumePending = null;
    bump();
    saveQueue();
  }

  /** Adopt what the native player is doing (lock-screen skips, auto-advance, errors). */
  function applyNativeState(st) {
    if (!st || st.ok === false) return;
    lastNative = st;
    if (st.error) pendingError = st.error;
    if (st.count > 0 && st.media_id && st.media_id !== currentId) {
      let idx = queue[st.index] === st.media_id ? st.index : queue.indexOf(st.media_id);
      if (idx < 0) {
        // queue changed natively (should not happen): re-adopt the native order
        const ids = parse(N.queueIds(), []);
        if (Array.isArray(ids) && ids.length) {
          queue = ids;
          idx = queue.indexOf(st.media_id);
        }
      }
      qIndex = idx;
      commitCurrent(st.media_id);
    } else if (st.count > 0 && st.index !== qIndex && queue[st.index] === st.media_id) {
      qIndex = st.index;
      saveQueue();
    }
  }

  function queuePreview() {
    if (qIndex < 0) return [];
    return queue.slice(qIndex + 1, qIndex + 11).map((id) => trackMap.get(id)).filter(Boolean).map(decorate);
  }
  function playResult() {
    return {
      ok: true,
      current_track: currentId ? decorate(trackMap.get(currentId)) : null,
      queue_preview: queuePreview(),
      queue_version: queueVersion,
      dynamic_palette: dynamicPalette,
    };
  }

  function shuffleAfter(current) {
    unshuffled = queue.slice();
    const rest = queue.filter((id) => id !== current);
    for (let i = rest.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [rest[i], rest[j]] = [rest[j], rest[i]];
    }
    queue = current ? [current, ...rest] : rest;
    qIndex = current ? 0 : -1;
  }

  function applyAudioSettings() {
    try {
      N.setEq(Boolean(config.eq_enabled), Number(config.eq_preamp || 0), JSON.stringify(config.eq_bands || []));
      N.setRoom(JSON.stringify(config.room_params || P.room.none));
    } catch (e) {
      /* ignore */
    }
    if (!serviceReady) return;
    native(() => N.setVolume(config.muted ? 0 : Number(config.volume ?? 0.85)));
    native(() => N.setRepeat(config.repeat || "all"));
    native(() => N.setSpeedPitch(Number(config.speed || 1), Number(config.pitch_semitones || 0), Boolean(config.link_speed_pitch)));
  }

  // Android may kill the playback service after a long pause in the background. Before,
  // the page never reconnected: play/next answered "no está listo" until the app restarted.
  const readyWaiters = [];
  function markServiceLost() {
    serviceReady = false;
    lastNative = { playing: false, position: lastNative.position || 0, duration: lastNative.duration || 0, count: 0, index: -1, media_id: null };
  }
  function waitService(ms = 5000) {
    if (serviceReady) return Promise.resolve(true);
    try {
      N.reconnect();
    } catch (e) {
      /* old native side */
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(serviceReady), ms);
      readyWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }
  const NOT_READY = /no est[aá] listo/i;
  function stateOrLost() {
    const st = native(() => N.state());
    if (st.ok === false && NOT_READY.test(String(st.error || ""))) markServiceLost();
    return st;
  }
  listeners.service_lost.push(markServiceLost);

  function onServiceReady() {
    if (serviceReady) return;
    serviceReady = true;
    readyWaiters.splice(0).forEach((fn) => fn());
    applyAudioSettings();
    const st = native(() => N.state());
    if (st.count > 0) {
      // Music kept playing in the background while the UI was closed: adopt it.
      const ids = parse(N.queueIds(), []);
      if (Array.isArray(ids) && ids.length) {
        queue = ids;
        unshuffled = null;
      }
      applyNativeState(st);
      bump();
    }
  }
  listeners.service_ready.push(onServiceReady);

  // What played while the screen was off: the page is frozen then (timers paused), so the
  // service remembers the songs and the position, and we pick them up here.
  function adoptPlaybackMemory() {
    let m = {};
    try {
      m = parse(N.playbackMemory(), {});
    } catch (e) {
      return;
    }
    const played = Array.isArray(m.played) ? m.played : [];
    if (played.length) {
      let h = (config.history || []).slice();
      played.forEach((id) => {
        if (!trackMap.has(id)) return;
        h = h.filter((x) => x !== id);
        h.unshift(id);
      });
      setCfg({ history: h.slice(0, 50) });
      try {
        N.clearPlayed();
      } catch (e) {
        /* ignore */
      }
    }
    if (m.last_id && trackMap.has(m.last_id) && !lastNative.count) {
      if (m.last_id !== currentId) {
        currentId = m.last_id;
        setCfg({ last_track_id: currentId });
        const at = queue.indexOf(currentId);
        if (at >= 0) qIndex = at;
        paletteFor = null;
        bump();
      }
      if (config.resume_playback !== false && m.last_pos > 0) {
        resumePending = Number(m.last_pos) / 1000;
        setCfg({ resume: { track_id: currentId, position: Math.round(resumePending) } });
      }
    }
  }
  listeners.visible.push(() => {
    adoptPlaybackMemory();
    if (serviceReady) applyNativeState(stateOrLost());
    else waitService();
  });

  listeners.permission.push((p) => {
    if (p && p.granted) scanLibrary();
    else pendingError = "Sin permiso de música: el reproductor no puede ver tus canciones. Actívalo en Ajustes > Apps > Disco Music Player > Permisos.";
  });

  applyAudioSettings();
  try {
    if (parse(N.info(), {}).ready) onServiceReady();
  } catch (e) {
    /* not ready yet */
  }
  setLibrary(parse(N.getLibrary(), []));
  adoptPlaybackMemory();

  // remember the position of long mixes
  setInterval(() => {
    if (currentId && lastNative.playing) setCfg({ resume: { track_id: currentId, position: Math.round(lastNative.position) } });
  }, 5000);

  // ------------------------------------------------------------------ the API used by app.js
  const api = {
    // window controls (desktop only)
    minimize_window() {
      N.exitApp();
      return { ok: true };
    },
    toggle_maximize() {
      return { ok: true };
    },
    set_compact_mode() {
      return { compact_mode: false };
    },
    close_app() {
      N.exitApp();
      return { ok: true };
    },

    get_initial_state() {
      const initialTracks = getTracks("");
      return {
        config: Object.assign({}, config, { compact_mode: false }),
        presets: { eq_frequencies: P.eq_frequencies, eq_labels: P.eq_labels, eq: P.eq, room: P.room, themes: P.themes },
        tracks: initialTracks,
        albums: getAlbums("", initialTracks),
        folders: getFoldersStatus(),
        folder_tree: getFolderTree(),
        history: resolvedHistory(),
        pins: resolvedPins(),
        current_track: currentId ? decorate(trackMap.get(currentId)) : null,
        queue_preview: queuePreview(),
        queue_version: queueVersion,
        resume_position: resumePending || 0,
        dynamic_palette: dynamicPalette,
        scan_status: scanStatus,
        cover_job_status: { running: false },
      };
    },

    get_library_snapshot(query) {
      const list = getTracks(query || "");
      return {
        tracks: list,
        albums: getAlbums("", list),
        folders: getFoldersStatus(),
        folder_tree: getFolderTree(),
        history: resolvedHistory(),
        pins: resolvedPins(),
        current_track: currentId ? decorate(trackMap.get(currentId)) : null,
        dynamic_palette: dynamicPalette,
      };
    },

    // folders: Android shows every song; folders can be hidden (WhatsApp, recordings...)
    async add_music_folder() {
      const res = await nativeAsync((id) => N.pickFolder(id));
      if (!res || !res.ok) return { ok: false, cancelled: true };
      await scanLibrary();
      return { ok: true, name: res.name };
    },
    async remove_music_folder(path) {
      const custom = parse(N.customFolders(), []).find((c) => c.uri === path);
      if (custom) {
        N.removeFolder(path);
        setCfg({ disabled_folders: (config.disabled_folders || []).filter((d) => d !== custom.name) });
        await scanLibrary();
        return api.get_library_snapshot("");
      }
      return api.toggle_music_folder(path, false);
    },
    toggle_music_folder(path, enabled) {
      const custom = parse(N.customFolders(), []).find((c) => c.uri === path);
      const key = custom ? custom.name : path;
      const dis = new Set(config.disabled_folders || []);
      if (enabled) dis.delete(key);
      else dis.add(key);
      setCfg({ disabled_folders: [...dis] });
      setLibrary(rawTracks);
      // hidden folder: its songs leave the queue too (before, they kept playing)
      const before = queue.length;
      const cur = queue[qIndex];
      queue = queue.filter((id) => playable(id) || id === cur);
      if (unshuffled) {
        const inQueue = new Set(queue);
        unshuffled = unshuffled.filter((id) => inQueue.has(id));
      }
      qIndex = cur ? queue.indexOf(cur) : -1;
      if (queue.length !== before) {
        bump();
        saveQueue();
        syncNativeQueue();
      }
      return api.get_library_snapshot("");
    },
    rescan_library() {
      if (!parse(N.info(), {}).has_permission) N.requestPermission();
      scanLibrary();
      return { ok: true };
    },

    // ---- playback
    async play_track(trackId, queueIds, keepQueue) {
      const t = trackMap.get(trackId);
      if (!t) return { ok: false, error: "Pista no encontrada en la biblioteca." };
      if (!serviceReady && !(await waitService())) return { ok: false, error: "El reproductor se está iniciando, intenta de nuevo." };
      if (queueIds && queueIds.length) {
        queue = [...new Set(queueIds)].filter((id) => playable(id) || id === trackId);
        unshuffled = null;
        if (config.shuffle) shuffleAfter(trackId);
      } else if (!keepQueue && (!queue.length || !queue.includes(trackId))) {
        queue = tracks.map((x) => x.id);
        unshuffled = null;
        if (config.shuffle) shuffleAfter(trackId);
      }
      let idx = queue.indexOf(trackId);
      if (idx < 0) {
        queue.splice(Math.max(0, qIndex + 1), 0, trackId);
        idx = queue.indexOf(trackId);
      }
      qIndex = idx;
      const res = startNative(qIndex, 0, true);
      if (res.ok === false) return res;
      commitCurrent(queue[qIndex] || trackId);
      return playResult();
    },

    play_album(albumId, startIndex) {
      const alb = getAlbums("").find((a) => a.album_id === albumId);
      if (!alb || !alb.track_ids.length) return { ok: false, error: "Álbum vacío." };
      const i = Math.max(0, Math.min(startIndex || 0, alb.track_ids.length - 1));
      return api.play_track(alb.track_ids[i], alb.track_ids);
    },

    play_files(tracksList) {
      return tracksList;
    },

    async toggle_play_pause() {
      if (!serviceReady && !(await waitService())) return { ok: false, error: "El reproductor se está iniciando…" };
      const st = stateOrLost();
      if (st.ok === false) return { ok: false, error: st.error || "El reproductor no respondió." };
      if (!st.count) {
        const target = currentId && trackMap.has(currentId) ? currentId : queue[0] || (tracks[0] && tracks[0].id);
        if (!target) return { ok: false, error: "No hay música. Revisa el permiso de audio." };
        if (!queue.includes(target)) {
          queue = tracks.map((x) => x.id);
          unshuffled = null;
          if (!queue.includes(target)) queue.unshift(target);
          // shuffle was on but the rebuilt queue was in library order
          if (config.shuffle) shuffleAfter(target);
        }
        qIndex = queue.indexOf(target);
        const resume = resumePending && resumePending > 5 ? resumePending : 0;
        const res = startNative(qIndex, resume, true);
        if (res.ok === false) return res;
        commitCurrent(target);
        return playResult();
      }
      const next = st.play_when_ready ? native(() => N.pause()) : native(() => N.play());
      applyNativeState(next);
      return { ok: true, playing: !st.play_when_ready };
    },

    async next_track() {
      if (!serviceReady) await waitService();
      if (serviceReady && lastNative.count) {
        applyNativeState(native(() => N.next()));
        return playResult();
      }
      // nothing loaded natively (service restarted): start the next song of our queue
      if (!queue.length) return { ok: false, error: "La cola está vacía." };
      qIndex = (qIndex + 1) % queue.length;
      const res = startNative(qIndex, 0, true);
      if (res.ok === false) return res;
      commitCurrent(queue[qIndex]);
      return playResult();
    },

    async prev_track() {
      if (!serviceReady) await waitService();
      if (serviceReady && lastNative.count) {
        applyNativeState(native(() => N.prev()));
        return playResult();
      }
      if (!queue.length) return { ok: false };
      qIndex = qIndex > 0 ? qIndex - 1 : queue.length - 1;
      const res = startNative(qIndex, 0, true);
      if (res.ok === false) return res;
      commitCurrent(queue[qIndex]);
      return playResult();
    },

    seek(seconds) {
      if (!lastNative.count) {
        resumePending = Number(seconds) || 0;
        return { ok: true, position: resumePending };
      }
      const st = native(() => N.seek(Number(seconds) || 0));
      applyNativeState(st);
      return { ok: true, position: st.position || 0 };
    },

    // ---- queue
    get_queue() {
      return {
        items: queue
          .map((id, i) => {
            const t = trackMap.get(id);
            return t ? { index: i, id, title: t.title, artist: t.artist, album: t.album, duration: t.duration, cover_url: coverUrl(t), format: t.format || "", bitrate: t.bitrate || 0, sample_rate: t.sample_rate || 0, bit_depth: t.bit_depth || 0 } : null;
          })
          .filter(Boolean),
        current_index: qIndex,
        version: queueVersion,
      };
    },
    queue_move(from, to) {
      const n = queue.length;
      if (!(from >= 0 && from < n && to >= 0 && to < n) || from === to) return { ok: false };
      const [item] = queue.splice(from, 1);
      queue.splice(to, 0, item);
      if (from === qIndex) qIndex = to;
      else if (from < qIndex && qIndex <= to) qIndex -= 1;
      else if (to <= qIndex && qIndex < from) qIndex += 1;
      bump();
      saveQueue();
      syncNativeQueue();
      return Object.assign({ ok: true }, api.get_queue());
    },
    queue_remove(index) {
      if (!(index >= 0 && index < queue.length) || index === qIndex) return { ok: false, error: "No puedes quitar la pista que está sonando." };
      const [removed] = queue.splice(index, 1);
      if (index < qIndex) qIndex -= 1;
      // it must not come back when shuffle is turned off
      if (unshuffled) unshuffled = unshuffled.filter((id) => id !== removed);
      bump();
      saveQueue();
      syncNativeQueue();
      return Object.assign({ ok: true }, api.get_queue());
    },
    queue_add(ids, playNext) {
      // no duplicates: a song that was already waiting is moved (duplicates made the queue
      // jump back to the first copy and repeat songs)
      const cur = queue[qIndex];
      const add = [...new Set(ids || [])].filter((id) => playable(id) && id !== cur);
      if (!add.length) return { ok: false, error: ids && ids.includes(cur) ? "Esa pista ya está sonando." : undefined };
      add.forEach((id) => {
        const at = queue.indexOf(id);
        if (at >= 0) {
          queue.splice(at, 1);
          if (at < qIndex) qIndex -= 1;
        }
      });
      if (playNext && qIndex >= 0) queue.splice(qIndex + 1, 0, ...add);
      else queue.push(...add);
      if (unshuffled) {
        unshuffled = unshuffled.filter((id) => !add.includes(id));
        const at = playNext && cur ? unshuffled.indexOf(cur) : -1;
        if (at >= 0) unshuffled.splice(at + 1, 0, ...add);
        else unshuffled.push(...add);
      }
      bump();
      saveQueue();
      syncNativeQueue();
      return { ok: true, count: add.length, queue_preview: queuePreview(), queue_version: queueVersion };
    },
    queue_clear() {
      const cur = queue[qIndex];
      queue = cur ? [cur] : [];
      qIndex = cur ? 0 : -1;
      unshuffled = null;
      bump();
      saveQueue();
      syncNativeQueue();
      return Object.assign({ ok: true }, api.get_queue());
    },
    async queue_play_index(index) {
      if (!(index >= 0 && index < queue.length)) return { ok: false };
      if (!serviceReady) await waitService();
      if (serviceReady && lastNative.count === queue.length) {
        applyNativeState(native(() => N.playIndex(index)));
        return playResult();
      }
      qIndex = index;
      const res = startNative(index, 0, true);
      if (res.ok === false) return res;
      commitCurrent(queue[qIndex]);
      return playResult();
    },

    // ---- files, timer, extras
    async open_files() {
      const res = await nativeAsync((id) => N.pickAudio(id));
      if (!res || !res.ok) return { ok: false, cancelled: true };
      const picked = (res.tracks || []).filter((t) => t && t.id);
      if (!picked.length) return { ok: false, error: "No se pudo leer ningún archivo." };
      const known = new Set(rawTracks.map((t) => t.id));
      setLibrary(rawTracks.concat(picked.filter((t) => !known.has(t.id))));
      picked.forEach((t) => trackMap.set(t.id, t));
      const out = await api.play_track(picked[0].id, picked.map((t) => t.id));
      out.library_changed = true;
      return out;
    },
    set_sleep_timer(minutes, endOfTrack) {
      const st = native(() => N.setSleep(Number(minutes) || 0, Boolean(endOfTrack)));
      const s = st.sleep || { remaining: 0, end_of_track: Boolean(endOfTrack) };
      return { ok: st.ok !== false, remaining: s.remaining, end_of_track: s.end_of_track };
    },
    reveal_in_folder() {
      return { ok: false, error: "En Android no se puede abrir la carpeta del archivo." };
    },
    set_ui_prefs(prefs) {
      config.ui_prefs = Object.assign({}, config.ui_prefs || {}, prefs || {});
      saveConfig();
      return { ok: true, ui_prefs: config.ui_prefs };
    },
    set_option(key, value) {
      if (key !== "resume_playback" && key !== "perfect_slow") return { ok: false };
      setCfg({ [key]: value });
      return { ok: true, [key]: value };
    },

    // ---- volume, shuffle, repeat
    set_volume(volume, muted) {
      const v = Math.max(0, Math.min(1, Number(volume)));
      const m = muted === undefined || muted === null ? Boolean(config.muted) : Boolean(muted);
      setCfg({ volume: v, muted: m });
      if (serviceReady) native(() => N.setVolume(m ? 0 : v));
      return { volume: v, muted: m };
    },
    set_shuffle(enabled, reshuffle) {
      // reshuffle: "mezclar" in the queue mixes again even if shuffle was already on
      const on = Boolean(enabled);
      const cur = queue[qIndex];
      if (on && (reshuffle || !config.shuffle)) {
        const original = unshuffled;
        shuffleAfter(cur);
        if (original) unshuffled = original; // keep the real original order, not the last mix
      } else if (!on && unshuffled) {
        queue = unshuffled.filter((id) => trackMap.has(id));
        unshuffled = null;
        qIndex = cur ? queue.indexOf(cur) : -1;
      }
      setCfg({ shuffle: on });
      bump();
      saveQueue();
      syncNativeQueue();
      return { shuffle: on, queue_preview: queuePreview(), queue_version: queueVersion };
    },
    cycle_repeat() {
      const order = ["off", "all", "one"];
      const cur = config.repeat || "all";
      const next = order[(order.indexOf(cur) + 1) % order.length] || "all";
      setCfg({ repeat: next });
      if (serviceReady) native(() => N.setRepeat(next));
      return { repeat: next };
    },

    // ---- audio quality (format, sample rate, bit depth, bitrate)
    async get_audio_info(trackId) {
      const t = trackMap.get(trackId);
      if (!t) return { ok: false };
      const info = await nativeAsync((id) => N.audioInfoAsync(id, t.path));
      if (info && info.ok) {
        for (const k of ["format", "bitrate", "sample_rate", "bit_depth"]) if (info[k]) t[k] = info[k];
      }
      return info || { ok: false };
    },

    // ---- waveform seek bar
    async get_waveform(trackId) {
      const t = trackMap.get(trackId);
      if (!t) return { ok: false, peaks: [] };
      // cache key includes the file date: a replaced file gets a new waveform
      const peaks = await nativeAsync((id) => N.waveformAsync(id, `${t.id}_${t.mtime || 0}`, t.path));
      return { ok: Array.isArray(peaks) && peaks.length > 0, peaks: Array.isArray(peaks) ? peaks : [] };
    },

    // ---- visualizer + tick
    get_spectrum() {
      if (!serviceReady) return [];
      return parse(N.spectrum(), []);
    },
    get_playback_tick(clientVersion) {
      if (serviceReady) applyNativeState(stateOrLost());
      const cur = currentId ? trackMap.get(currentId) : null;
      const hasSource = lastNative.count > 0;
      const err = pendingError;
      pendingError = null;
      const done = scanJustFinished;
      scanJustFinished = false;
      const out = {
        playing: Boolean(lastNative.playing),
        position: hasSource ? Number(lastNative.position || 0) : resumePending || 0,
        duration: hasSource && lastNative.duration ? Number(lastNative.duration) : cur ? Number(cur.duration || 0) : 0,
        current_id: currentId,
        queue_version: queueVersion,
        scan_status: scanStatus,
        scan_just_finished: done,
        cover_job_status: { running: false },
        cover_just_finished: false,
        error: err,
        sleep: lastNative.sleep || null,
      };
      if (clientVersion !== queueVersion) {
        out.current_track = cur ? decorate(cur) : null;
        out.queue_preview = queuePreview();
        out.dynamic_palette = dynamicPalette;
      }
      return out;
    },

    // ---- EQ, room, speed
    set_eq(enabled, preamp, bands, presetId) {
      setCfg({ eq_enabled: Boolean(enabled), eq_preamp: Number(preamp), eq_bands: (bands || []).slice(0, 10).map(Number), eq_preset: presetId || "custom" });
      N.setEq(Boolean(enabled), Number(preamp), JSON.stringify(config.eq_bands));
      return { ok: true };
    },
    apply_eq_preset(presetId) {
      const preset = P.eq[presetId] || (config.custom_eq_presets || {})[presetId];
      if (!preset) return { ok: false };
      api.set_eq(true, preset.preamp, preset.bands.slice(), presetId);
      return { ok: true, preamp: preset.preamp, bands: preset.bands, preset_id: presetId };
    },
    save_custom_eq_preset(name, preamp, bands) {
      const clean = String(name || "").trim();
      if (!clean) return { ok: false, error: "Nombre vacío." };
      const pid = "custom_" + clean.toLowerCase().replace(/\s+/g, "_");
      const custom = Object.assign({}, config.custom_eq_presets || {});
      custom[pid] = { name: clean, preamp: Number(preamp), bands: (bands || []).slice(0, 10).map(Number) };
      setCfg({ custom_eq_presets: custom, eq_preset: pid });
      return { ok: true, preset_id: pid, custom_eq_presets: custom };
    },
    set_room_effect(presetId, params) {
      const base = Object.assign({}, P.room[presetId] || P.room.none, params || {});
      setCfg({ room_preset: presetId, room_params: base });
      N.setRoom(JSON.stringify(base));
      return { ok: true, room_preset: presetId, room_params: base };
    },
    set_speed_pitch(speed, pitch, linked) {
      const s = Math.max(0.5, Math.min(2, Number(speed) || 1));
      const p = Math.max(-12, Math.min(12, Number(pitch) || 0));
      setCfg({ speed: s, pitch_semitones: p, link_speed_pitch: Boolean(linked) });
      if (serviceReady) native(() => N.setSpeedPitch(s, p, Boolean(linked)));
      return { ok: true, speed: s, pitch_semitones: p, link_speed_pitch: Boolean(linked) };
    },

    // ---- covers
    async search_online_covers(trackId, albumId, query) {
      let t = trackId ? trackMap.get(trackId) : null;
      if (!t && albumId) t = rawTracks.find((x) => x.album_id === albumId);
      if (query) {
        t = { title: String(query.title || ""), artist: String(query.artist || ""), album: String(query.album || ""), album_artist: "" };
        if (!t.title && !t.artist && !t.album) return { ok: false, error: "Escribe el nombre de la canción, del artista o del álbum." };
      }
      if (!t) return { ok: true, results: [] };
      const artist = /desconocido/i.test(t.album_artist || t.artist || "") ? "" : t.album_artist || t.artist;
      const album = /desconocido|archivos abiertos|singles/i.test(t.album || "") ? "" : t.album;
      const queries = [];
      if (artist && album) queries.push([`${artist} ${album}`, "album"]);
      if (artist && t.title) queries.push([`${artist} ${t.title}`, "song"]);
      if (album) queries.push([album, "album"]);
      if (t.title) queries.push([t.title, "song"]);
      const results = [];
      const seen = new Set();
      for (const [term, entity] of queries) {
        if (results.length >= 9) break;
        const url = `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&media=music&entity=${entity}&limit=12`;
        const text = await nativeAsync((id) => N.httpGetAsync(id, url));
        const data = parse(typeof text === "string" ? text : "", {});
        (data.results || []).forEach((it) => {
          const thumb = it.artworkUrl100;
          if (!thumb || results.length >= 9) return;
          const big = thumb.replace("100x100bb", "600x600bb");
          if (seen.has(big)) return;
          seen.add(big);
          results.push({ url: big, thumb_url: thumb, artist: it.artistName || "", album: it.collectionName || it.trackName || "", source: "iTunes" });
        });
      }
      if (results.length < 9) {
        const q = `${artist || ""} ${t.title || album || ""}`.trim();
        const text = await nativeAsync((id) => N.httpGetAsync(id, `https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=12`));
        const data = parse(typeof text === "string" ? text : "", {});
        (data.data || []).forEach((it) => {
          const al = it.album || {};
          if (!al.cover_xl || seen.has(al.cover_xl) || results.length >= 12) return;
          seen.add(al.cover_xl);
          results.push({ url: al.cover_xl, thumb_url: al.cover_medium || al.cover_xl, artist: (it.artist && it.artist.name) || "", album: al.title || "", source: "Deezer" });
        });
      }
      if (!results.length) return { ok: false, error: "No encontré carátulas (¿hay internet?)." };
      return { ok: true, results };
    },
    async assign_online_cover(imageUrl, trackId) {
      const t = trackId ? trackMap.get(trackId) : null;
      if (!t) return { ok: false, error: "Elige una canción: la carátula se guarda solo para esa pista." };
      const file = await nativeAsync((id) => N.downloadCoverAsync(id, imageUrl, "t_" + t.id));
      if (!file || typeof file !== "string") return { ok: false, error: "No se pudo descargar la imagen." };
      return finishCover(t, file);
    },
    async pick_local_cover(trackId) {
      const t = trackId ? trackMap.get(trackId) : null;
      if (!t) return { ok: false };
      const res = await nativeAsync((id) => N.pickImage(id, "t_" + t.id));
      if (!res || !res.ok || !res.cover_file) return { ok: false, cancelled: true };
      return finishCover(t, res.cover_file);
    },
    reset_track_cover(trackId) {
      const t = trackMap.get(trackId);
      if (!t) return { ok: false };
      const old = config.cover_overrides[`track:${t.id}`];
      delete config.cover_overrides[`track:${t.id}`];
      if (old) native(() => N.deleteCover(old));
      saveConfig();
      paletteFor = null;
      refreshPalette();
      bump();
      if (currentId) syncNativeQueue();
      return { ok: true, cover_url: coverUrl(t), dynamic_palette: dynamicPalette };
    },

    // ---- lyrics (LRCLIB), saved on the phone per song
    get_lyrics(trackId) {
      let data = null;
      try {
        data = parse(N.lyricsGet(trackId), null);
      } catch (e) {
        data = null;
      }
      if (!data) data = store.get("lyr_" + trackId, null); // not moved yet
      return { ok: true, lyrics: data };
    },
    async auto_lyrics(trackId) {
      const t = trackMap.get(trackId);
      if (!t) return { ok: false, error: "Pista no encontrada." };
      const title = cleanTitle(t.title);
      const artist = /desconocido/i.test(t.artist || "") ? "" : t.artist || "";
      const album = /desconocido|archivos abiertos|singles/i.test(t.album || "") ? "" : t.album || "";
      if (!title) return { ok: true, lyrics: null };
      if (artist) {
        let url = `${LRCLIB}/get?track_name=${encodeURIComponent(title)}&artist_name=${encodeURIComponent(artist)}`;
        if (album) url += `&album_name=${encodeURIComponent(album)}`;
        if (t.duration >= 1 && t.duration <= 3600) url += `&duration=${Math.round(t.duration)}`;
        const item = parse(await httpText(url), null);
        if (item && (item.syncedLyrics || item.plainLyrics)) return { ok: true, lyrics: saveLyrics(trackId, lyricEntry(item)) };
      }
      let cands = await lyricsSearch(title, artist);
      if (!cands.length) return { ok: true, lyrics: null };
      if (t.duration > 0) {
        const close = cands.filter((c) => c.duration && Math.abs(c.duration - t.duration) <= 4);
        if (close.length) cands = close;
      }
      return { ok: true, lyrics: saveLyrics(trackId, cands[0]) };
    },
    async search_lyrics(trackId, title, artist) {
      const t = trackMap.get(trackId);
      title = title || (t ? t.title : "");
      if (!String(title).trim()) return { ok: false, error: "Escribe el nombre de la canción." };
      const res = await lyricsSearch(cleanTitle(title), artist || "");
      return {
        ok: true,
        results: res.map((r) => ({
          lrclib_id: r.lrclib_id,
          title: r.title,
          artist: r.artist,
          album: r.album,
          duration: r.duration,
          synced: r.synced.length > 0,
          instrumental: r.instrumental,
          preview: (r.plain || r.synced.slice(0, 4).map((x) => x[1]).join(" / ")).slice(0, 140),
        })),
      };
    },
    choose_lyrics(trackId, lrclibId) {
      const e = lyricsCache.get(lrclibId);
      if (!e) return { ok: false, error: "Vuelve a buscar la letra." };
      return { ok: true, lyrics: saveLyrics(trackId, e) };
    },
    clear_lyrics(trackId) {
      try {
        localStorage.removeItem("lyr_" + trackId);
      } catch (e) {}
      try {
        N.lyricsDel(trackId);
      } catch (e) {}
      return { ok: true };
    },

    auto_fetch_missing_covers() {
      return { ok: false, error: "En Android las carátulas se leen de tus archivos. Usa «Buscar carátula» en un álbum para cambiarla." };
    },

    // ---- pins, favorites, themes
    toggle_favorite(trackId) {
      const favs = (config.favorites || []).slice();
      const i = favs.indexOf(trackId);
      if (i >= 0) favs.splice(i, 1);
      else favs.push(trackId);
      setCfg({ favorites: favs });
      return { ok: true, is_favorite: i < 0 };
    },
    toggle_pin(type, id) {
      const pins = (config.pins || []).slice();
      const i = pins.findIndex((p) => p.type === type && p.id === id);
      if (i >= 0) pins.splice(i, 1);
      else pins.unshift({ type, id });
      setCfg({ pins: pins.slice(0, 12) });
      return { ok: true, pinned: i < 0 };
    },
    set_theme(themeId, animatedBg) {
      const patch = { theme: themeId };
      if (animatedBg !== undefined && animatedBg !== null) patch.animated_bg = Boolean(animatedBg);
      setCfg(patch);
      if (themeId === "album_dynamic") refreshPalette();
      return { ok: true, theme: themeId, animated_bg: config.animated_bg !== false, dynamic_palette: dynamicPalette };
    },

    get_app_info() {
      const i = parse(N.info(), {});
      return { ok: true, version: i.version || "", version_code: i.version_code || 0 };
    },

    // ---- YouTube Music: desktop only for now
    yt_status() {
      return { available: false, has_saved_auth: false, connected: false };
    },
    yt_connect() {
      return { ok: false, error: "YouTube Music solo está disponible en la versión de PC." };
    },
    yt_disconnect() {
      return { ok: true };
    },
    yt_list_playlists() {
      return { ok: false, error: "YouTube Music solo está disponible en la versión de PC." };
    },
    yt_match_playlist() {
      return { ok: false, error: "YouTube Music solo está disponible en la versión de PC." };
    },
  };

  // ---- lyrics helpers
  const LRCLIB = "https://lrclib.net/api";
  const lyricsCache = new Map();
  async function httpText(url) {
    const text = await nativeAsync((id) => N.httpGetAsync(id, url));
    return typeof text === "string" ? text : "";
  }
  function cleanTitle(title) {
    let x = String(title || "").replace(/\s*[\(\[][^\)\]]*(official|video|audio|lyric|letra|visualizer|remaster|hd|4k|explicit)[^\)\]]*[\)\]]/gi, "");
    x = x.replace(/\s*-\s*(official|lyrics?|letra).*$/i, "");
    return x.trim() || String(title || "").trim();
  }
  function parseLrc(text) {
    const out = [];
    String(text || "")
      .split(/\r?\n/)
      .forEach((raw) => {
        const stamps = [...raw.matchAll(/\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g)];
        if (!stamps.length) return;
        const line = raw.replace(/\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g, "").trim();
        stamps.forEach((m) => {
          const frac = m[3] || "0";
          out.push([Number(m[1]) * 60 + Number(m[2]) + Number(frac) / Math.pow(10, frac.length), line]);
        });
      });
    return out.sort((a, b) => a[0] - b[0]);
  }
  function lyricEntry(item) {
    return {
      lrclib_id: item.id,
      title: item.trackName || item.name || "",
      artist: item.artistName || "",
      album: item.albumName || "",
      duration: item.duration || 0,
      instrumental: Boolean(item.instrumental),
      synced: parseLrc(item.syncedLyrics || ""),
      plain: item.plainLyrics || "",
    };
  }
  async function lyricsSearch(title, artist) {
    const tries = [];
    if (title && artist) tries.push(`track_name=${encodeURIComponent(title)}&artist_name=${encodeURIComponent(artist)}`);
    if (title) tries.push(`q=${encodeURIComponent(`${artist || ""} ${title}`.trim())}`, `track_name=${encodeURIComponent(title)}`);
    const seen = new Set();
    const out = [];
    for (const q of tries) {
      const arr = parse(await httpText(`${LRCLIB}/search?${q}`), []);
      (Array.isArray(arr) ? arr : []).forEach((item) => {
        const e = lyricEntry(item);
        if (seen.has(e.lrclib_id) || !(e.synced.length || e.plain || e.instrumental)) return;
        seen.add(e.lrclib_id);
        out.push(e);
        lyricsCache.set(e.lrclib_id, e);
      });
      if (out.length >= 8) break;
    }
    out.sort((a, b) => (a.synced.length ? 0 : 1) - (b.synced.length ? 0 : 1));
    return out.slice(0, 20);
  }
  function saveLyrics(trackId, e) {
    const data = Object.assign({}, e, { source: "LRCLIB" });
    let saved = false;
    try {
      saved = Boolean(N.lyricsSet(trackId, JSON.stringify(data)));
    } catch (err) {
      saved = false;
    }
    if (!saved) store.set("lyr_" + trackId, data);
    return data;
  }

  function finishCover(t, file) {
    const prev = config.cover_overrides[`track:${t.id}`];
    if (prev && prev !== file) native(() => N.deleteCover(prev));
    config.cover_overrides[`track:${t.id}`] = file;
    saveConfig();
    paletteFor = null;
    refreshPalette();
    bump();
    if (currentId) syncNativeQueue(); // new artwork in the notification
    return { ok: true, cover_url: `/covers/${encodeURIComponent(file)}`, cover_path: file, dynamic_palette: dynamicPalette };
  }

  refreshPalette();
  window.pywebview = { api };
})();
