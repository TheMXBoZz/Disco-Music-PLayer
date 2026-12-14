/* Disco Music Player — frontend controller */
(() => {
  "use strict";

  let api = null;
  let state = {
    config: {},
    presets: { eq_frequencies: [], eq_labels: [], eq: {}, room: {}, themes: {} },
    tracks: [], // what the lists show (search results when the search box has text)
    albums: [],
    allTracks: [], // the whole library
    allAlbums: [],
    folders: [],
    folder_tree: [],
    history: [],
    pins: [],
    current_track: null,
    queue_preview: [],
    dynamic_palette: null,
    active_view: "now-playing",
    active_album: null,
    active_folder: null,
    seeking: false,
    cover_target: { track_id: null, album_id: null },
    spectrum: new Array(32).fill(0),
    playing: false,
    position: 0,
    duration: 0,
    queue_version: -1,
    queue_items: [],
    queue_current: -1,
    ui: {},
  };

  const NAV_VIEWS = [
    ["now-playing", "reproduciendo"],
    ["queue", "cola"],
    ["pins", "pins & historial"],
    ["tracks", "pistas"],
    ["albums", "álbumes"],
    ["folders", "carpetas"],
    ["ytmusic", "youtube music"],
    ["equalizer", "ecualizador"],
    ["effects", "efectos & tono"],
    ["settings", "configuración"],
    ["about", "acerca de"],
  ];
  const LOCKED_NAV = new Set(["now-playing", "settings", "about"]); // always visible
  const LEGACY_VIEWS = { themes: "settings", personalize: "settings" };
  const DEFAULT_PREFS = {
    custom_palette: null,
    scale: 1,
    density: "comfortable",
    np_layout: "left",
    cover_size: 370,
    show_spectrum: true,
    cover_style: "cd",
    show_upnext: true,
    show_remaining: true,
    col_thumb: true,
    col_album: true,
    col_duration: true,
    col_actions: true,
    nav_order: NAV_VIEWS.map((v) => v[0]),
    nav_hidden: [],
    start_view: "now-playing",
    sort: "artist",
    sort_dir: 1,
  };

  const $ = (id) => document.getElementById(id);
  const ICON_PHOTO =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4.5" width="18" height="15" rx="2.5"></rect><circle cx="8.5" cy="9.5" r="1.8"></circle><path d="M21 16l-5.2-5.2L6 19.5"></path></svg>';

  // ---- Safe bridge: every Python call gets a timeout and never throws ----
  // (a hung or failed call used to freeze the tick loop and leave the player
  //  "stuck" on the now-playing screen). This is also the seam where an
  //  Android/JS backend can be plugged in later.
  const DIALOG_CALLS = new Set(["add_music_folder", "open_files", "pick_local_cover"]);
  function withTimeout(promise, ms) {
    if (!ms) return promise;
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), ms);
      }),
    ]).finally(() => clearTimeout(timer));
  }
  function friendlyError(err) {
    const msg = String((err && err.message) || err || "");
    if (msg === "timeout") return "El reproductor tardó demasiado en responder.";
    return msg || "Error inesperado";
  }
  function makeSafeApi(raw) {
    return new Proxy(
      {},
      {
        get(_, name) {
          return (...args) => {
            const fn = raw[name];
            if (typeof fn !== "function") {
              return Promise.resolve({ ok: false, error: `Función no disponible: ${String(name)}` });
            }
            const n = String(name);
            const ms = DIALOG_CALLS.has(n)
              ? 0
              : n === "get_playback_tick"
              ? 3000
              : n.startsWith("yt_") || n.includes("cover") || n.includes("lyrics") || n.includes("snapshot") || n === "get_initial_state"
              ? 120000
              : 20000;
            return withTimeout(Promise.resolve().then(() => fn.apply(raw, args)), ms).then(
              (res) => (res === undefined || res === null ? { ok: true } : res),
              (err) => ({ ok: false, error: friendlyError(err) })
            );
          };
        },
      }
    );
  }

  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    const ss = `${rem < 10 ? "0" : ""}${rem}`;
    // long mixes: 2:00:00 instead of 120:00
    return h ? `${h}:${m < 10 ? "0" : ""}${m}:${ss}` : `${m}:${ss}`;
  }

  function showToast(msg, duration = 3000) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(el._timer);
    el._timer = setTimeout(() => el.classList.add("hidden"), duration);
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // Lowercase without accents, so "cancion" finds "Canción" and "MUSICA" finds "música".
  function foldText(str) {
    return String(str || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();
  }

  // Calls fn at most every `ms` while a slider moves, and always once more with the final value.
  function throttle(fn, ms) {
    let last = 0;
    let timer = null;
    return function throttled() {
      const now = performance.now();
      clearTimeout(timer);
      if (now - last >= ms) {
        last = now;
        fn();
      } else {
        timer = setTimeout(() => {
          last = performance.now();
          fn();
        }, ms - (now - last));
      }
    };
  }

  // ---- Search: filters the library right here, instantly ----
  // Before, every keystroke asked Python for the whole library again (slow, answers could
  // arrive out of order, and it waited for the scan to finish). Also the results were only
  // shown if you were in "pistas" or "álbumes": from any other view nothing happened.
  const searchIndex = new Map();
  function searchHay(t) {
    let h = searchIndex.get(t);
    if (h === undefined) {
      const file = String(t.path || "").split(/[\\/]/).pop();
      h = foldText([t.title, t.artist, t.album_artist, t.album, t.genre, t.year, file].join(" "));
      searchIndex.set(t, h);
    }
    return h;
  }
  function searchQuery() {
    return ($("global-search").value || "").trim();
  }
  function applySearch() {
    const words = foldText(searchQuery()).split(/\s+/).filter(Boolean);
    if (!words.length) {
      state.tracks = state.allTracks;
      state.albums = state.allAlbums;
      return;
    }
    state.tracks = state.allTracks.filter((t) => {
      const h = searchHay(t);
      return words.every((w) => h.includes(w));
    });
    const hit = new Set(state.tracks.map((t) => t.album_id));
    state.albums = state.allAlbums.filter((a) => {
      if (hit.has(a.album_id)) return true;
      const h = foldText(`${a.album} ${a.artist} ${a.year || ""}`);
      return words.every((w) => h.includes(w));
    });
  }
  function setLibrary(tracks, albums) {
    state.allTracks = tracks || [];
    state.allAlbums = albums || [];
    searchIndex.clear();
    applySearch();
  }
  function renderSearchResults() {
    renderMainTracks();
    renderAlbumsGrid();
  }

  // ---- Theme Engine ----
  function applyTheme(themeId, animatedBg, dynamicPalette) {
    const themes = state.presets.themes || {};
    let pal = themes[themeId] || themes.disco_classic || {
      primary: "#ff6a00",
      secondary: "#ec008c",
      tertiary: "#8e2de2",
      glow: "rgba(236, 0, 140, 0.36)",
    };
    if (themeId === "album_dynamic" && dynamicPalette) {
      pal = dynamicPalette;
    }
    if (themeId === "custom" && state.ui.custom_palette) {
      pal = state.ui.custom_palette;
    }
    // Tornasol: the colours follow the phone's tilt (or the mouse); see holo.js
    const holo = themeId === "holo" && window.DiscoHolo;
    if (window.DiscoHolo) {
      if (holo) window.DiscoHolo.start();
      else window.DiscoHolo.stop();
    }
    const root = document.documentElement.style;
    if (!holo) {
      root.setProperty("--accent-1", pal.primary);
      root.setProperty("--accent-2", pal.secondary);
      root.setProperty("--accent-3", pal.tertiary);
      root.setProperty("--accent-glow", pal.glow);
    }

    document.body.classList.toggle("theme-animated", Boolean(animatedBg));
    $("theme-anim-toggle").checked = Boolean(animatedBg);

    document.querySelectorAll(".theme-card").forEach((card) => {
      card.classList.toggle("active", card.dataset.theme === themeId);
    });
  }

  // ---- Navigation ----
  function switchView(viewId) {
    viewId = LEGACY_VIEWS[viewId] || viewId;
    state.active_view = viewId;
    document.querySelectorAll(".nav-item").forEach((b) => {
      b.classList.toggle("active", b.dataset.view === viewId);
    });
    document.querySelectorAll(".view").forEach((v) => {
      v.classList.toggle("active", v.id === `view-${viewId}`);
    });
    const showMini = viewId !== "now-playing" && Boolean(state.current_track);
    $("mini-player").classList.toggle("hidden", !showMini);
    closePopovers();
    wave.lastKey = "";
    npSpecWasEmpty = false;
    if (typeof wakeVisualizers === "function") wakeVisualizers();
    if (viewId === "ytmusic") onYtViewOpened();
    if (viewId === "queue") loadQueue(true);
    if (viewId === "settings") {
      renderThemes();
      renderPersonalize();
    }
    if (viewId === "about") renderAbout();
    const stage = document.querySelector(".main-stage");
    if (stage) stage.scrollTop = 0;
  }

  // ---- Cover images that never get stuck ----
  // A cover can fail for a moment (file being rewritten, phone busy reading artwork).
  // Before, one failure hid it until the app restarted; now it retries and recovers.
  function setCoverImg(img, url, ph) {
    if (!img) return;
    if (!url) {
      img.dataset.src = "";
      img.classList.add("hidden");
      if (ph) ph.classList.remove("hidden");
      return;
    }
    if (img.dataset.src === url && img.dataset.ok === "1") {
      img.classList.remove("hidden");
      img.style.visibility = "";
      if (ph) ph.classList.add("hidden");
      return;
    }
    img.dataset.src = url;
    img.dataset.ok = "0";
    img.dataset.retry = "0";
    img.onload = () => {
      if (img.dataset.src !== url) return;
      img.dataset.ok = "1";
      img.style.visibility = "";
      img.classList.remove("hidden");
      if (ph) ph.classList.add("hidden");
    };
    img.onerror = () => {
      if (img.dataset.src !== url) return;
      const n = Number(img.dataset.retry || 0);
      if (n < 2) {
        img.dataset.retry = String(n + 1);
        setTimeout(() => {
          if (img.dataset.src === url) img.src = url + (url.includes("?") ? "&" : "?") + "r=" + Date.now();
        }, 600 * (n + 1));
        return;
      }
      img.classList.add("hidden");
      if (ph) ph.classList.remove("hidden");
    };
    img.src = url;
  }
  // thumbnails in lists: one quiet retry before giving up
  document.addEventListener(
    "error",
    (e) => {
      const el = e.target;
      if (!el || el.tagName !== "IMG" || el.id === "np-cover-img" || el.id === "mini-cover") return;
      const src = el.getAttribute("src") || "";
      if (!src || src.startsWith("data:") || el.dataset.retried) return;
      el.dataset.retried = "1";
      setTimeout(() => {
        el.src = src + (src.includes("?") ? "&" : "?") + "r=" + Date.now();
      }, 700);
    },
    true
  );

  // ---- Now Playing Rendering ----
  function renderNowPlaying() {
    if (state.current_track) loadWaveform(state.current_track);
    const t = state.current_track;
    const artLayer = $("ambient-art-layer");
    if (!t) {
      $("np-artist").textContent = "DISCO MUSIC PLAYER";
      $("np-album").textContent = "Agrega una carpeta de música para empezar";
      $("np-title").textContent = "Sin reproducción activa";
      $("np-meta-line").textContent = "Listo";
      setCoverImg($("np-cover-img"), "", $("np-cover-placeholder"));
      artLayer.style.backgroundImage = "none";
      $("mini-player").classList.add("hidden");
      if (lyr.on) loadLyricsFor(null);
      return;
    }

    $("np-artist").textContent = (t.artist || "Artista Desconocido").toUpperCase();
    $("np-album").textContent = t.album || "Singles";
    $("np-title").textContent = t.title || "Sin título";
    $("np-title").title = t.title || "";
    $("np-meta-line").textContent = `${t.genre || "Música"}${t.year ? " • " + t.year : ""}`;
    renderNpQuality();

    setCoverImg($("np-cover-img"), t.cover_url, $("np-cover-placeholder"));
    setCoverImg($("mini-cover"), t.cover_url, $("mini-cover-ph"));
    artLayer.style.backgroundImage = t.cover_url ? `url("${t.cover_url}")` : "none";
    if (lyr.on) loadLyricsFor(t);
    $("ctrl-fav").classList.toggle("fav-active", Boolean(t.is_favorite));
    $("mini-title").textContent = t.title;
    $("mini-artist").textContent = t.artist;
    $("mini-player").classList.toggle("hidden", state.active_view === "now-playing");

    // Up Next Queue
    const qList = $("np-queue-list");
    if (!state.queue_preview || state.queue_preview.length === 0) {
      qList.innerHTML = `<div class="queue-row-artist">Fin de la cola actual</div>`;
    } else {
      qList.innerHTML = state.queue_preview
        .map(
          (q) => `
          <div class="queue-row" data-track-id="${escapeHtml(q.id)}">
            <span class="queue-row-title">${escapeHtml(q.title)}</span>
            <span class="queue-row-artist">${escapeHtml(q.artist)}</span>
          </div>`
        )
        .join("");
      qList.querySelectorAll(".queue-row").forEach((row) => {
        row.addEventListener("click", () => playTrack(row.dataset.trackId, null, true));
      });
    }
  }

  function showNpError(msg) {
    if (!msg) {
      $("np-error").classList.add("hidden");
      return;
    }
    $("np-error-text").textContent = msg;
    $("np-error").classList.remove("hidden");
  }

  function updatePlayingHighlight() {
    const curId = state.current_track ? state.current_track.id : null;
    document.querySelectorAll(".track-row[data-track-id]:not(.queue-row-full)").forEach((row) => {
      row.classList.toggle("playing", row.dataset.trackId === curId);
    });
    refreshYtPlayingHighlight();
    if (state.active_view === "queue") loadQueue(false);
  }

  function renderTransportControls() {
    const cfg = state.config;
    $("ctrl-shuffle").classList.toggle("active", Boolean(cfg.shuffle));
    const rep = cfg.repeat || "all";
    $("ctrl-repeat").classList.toggle("active", rep !== "off");
    $("repeat-badge").classList.toggle("hidden", rep !== "one");

    const playing = state.playing;
    $("icon-play").classList.toggle("hidden", playing);
    $("icon-pause").classList.toggle("hidden", !playing);
    $("mini-icon-play").classList.toggle("hidden", playing);
    $("mini-icon-pause").classList.toggle("hidden", !playing);

    const vol = cfg.muted ? 0 : cfg.volume ?? 0.85;
    $("ctrl-volume").value = vol;
    $("vol-label").textContent = `${Math.round(vol * 100)}%`;

    updateSidebarBadges();
  }

  function updateSidebarBadges() {
    const cfg = state.config;
    $("badge-eq").classList.toggle("on", Boolean(cfg.eq_enabled));
    $("badge-fx").classList.toggle("on", (cfg.room_preset || "none") !== "none");
    const spd = Number(cfg.speed ?? 1.0).toFixed(2).replace(/\.00$/, ".0");
    $("badge-speed").textContent = `${spd}x`;
    $("badge-speed").classList.toggle("on", Math.abs((cfg.speed ?? 1.0) - 1.0) > 0.01 || Math.abs(cfg.pitch_semitones ?? 0) > 0.01);
  }

  // ---- Track & Album Builders ----
  function renderTracksList(container, tracks, queueIds) {
    if (!tracks.length) {
      container.innerHTML = `<div class="view-subtitle" style="padding:18px 0;">No se encontraron pistas. Agrega una carpeta de música en "carpetas".</div>`;
      return;
    }
    const curId = state.current_track ? state.current_track.id : null;
    container.innerHTML = tracks
      .map((t) => {
        const thumb = t.cover_url
          ? `<img class="track-thumb" src="${escapeHtml(t.cover_url)}" loading="lazy" alt="" />`
          : `<div class="track-thumb">♪</div>`;
        return `
          <div class="track-row ${t.id === curId ? "playing" : ""} ${t.is_favorite ? "is-fav" : ""}" data-track-id="${escapeHtml(t.id)}">
            ${thumb}
            <div class="track-title-cell" title="${escapeHtml(t.title)}">${escapeHtml(t.title)}</div>
            <div class="track-sub-cell">${escapeHtml(t.artist)}</div>
            <div class="track-sub-cell col-album">${escapeHtml(t.album)}</div>
            <div class="track-dur-cell">${fmtTime(t.duration)}</div>
            <div class="track-row-actions">
              <button class="mini-action-btn icon-only btn-track-cover" data-track-id="${escapeHtml(t.id)}" title="Cambiar carátula de esta canción">${ICON_PHOTO}</button>
            </div>
          </div>`;
      })
      .join("");

    container.querySelectorAll(".track-row").forEach((row) => {
      row.addEventListener("click", (e) => {
        if (e.target.closest(".btn-track-cover")) return;
        playTrack(row.dataset.trackId, queueIds || tracks.map((x) => x.id));
      });
    });
    container.querySelectorAll(".btn-track-cover").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        openCoverModal({ track_id: btn.dataset.trackId });
      });
    });
  }

  function sortedTracks() {
    const key = state.ui.sort || "artist";
    const dir = state.ui.sort_dir === -1 ? -1 : 1;
    const list = state.tracks.slice();
    const txt = (v) => String(v || "").toLocaleLowerCase();
    const cmp = {
      artist: (a, b) =>
        txt(a.artist).localeCompare(txt(b.artist)) ||
        txt(a.album).localeCompare(txt(b.album)) ||
        String(a.album_id).localeCompare(String(b.album_id)) ||
        (a.disc_number - b.disc_number) ||
        (a.track_number - b.track_number),
      title: (a, b) => txt(a.title).localeCompare(txt(b.title)),
      album: (a, b) =>
        txt(a.album).localeCompare(txt(b.album)) ||
        txt(a.album_artist || a.artist).localeCompare(txt(b.album_artist || b.artist)) ||
        String(a.album_id).localeCompare(String(b.album_id)) ||
        (a.disc_number - b.disc_number) ||
        (a.track_number - b.track_number),
      duration: (a, b) => (a.duration || 0) - (b.duration || 0),
      recent: (a, b) => (b.mtime || 0) - (a.mtime || 0),
      favorites: (a, b) => (b.is_favorite ? 1 : 0) - (a.is_favorite ? 1 : 0) || txt(a.artist).localeCompare(txt(b.artist)),
    }[key];
    if (cmp) list.sort((a, b) => dir * cmp(a, b));
    return list;
  }

  function renderMainTracks() {
    const list = sortedTracks();
    const q = searchQuery();
    $("tracks-count-label").textContent = q
      ? `${list.length} resultado${list.length === 1 ? "" : "s"} para «${q}» de ${state.allTracks.length} canciones`
      : `${state.allTracks.length} canciones en tu biblioteca`;
    if (q && !list.length) {
      $("tracks-list").innerHTML = `<div class="view-subtitle" style="padding:18px 0;">Nada coincide con «${escapeHtml(q)}». Prueba con otra palabra del título, artista o álbum.</div>`;
    } else {
      renderTracksList($("tracks-list"), list, list.map((t) => t.id));
    }
    document.querySelectorAll("#tracks-sort [data-sort]").forEach((b) => {
      b.classList.toggle("active", b.dataset.sort === (state.ui.sort || "artist"));
    });
    $("tracks-sort-dir").textContent = state.ui.sort_dir === -1 ? "↑" : "↓";
  }

  // ---- Audio quality ("FLAC · 24-bit / 96 kHz", "MP3 · 320 kbps") ----
  const LOSSLESS = new Set(["FLAC", "ALAC", "WAV", "AIFF", "APE", "WV", "DSD", "PCM"]);
  const audioInfoCache = new Map();
  function qualityOf(t) {
    if (!t) return null;
    const extra = audioInfoCache.get(t.id) || {};
    const fmt = String(extra.format || t.format || "").toUpperCase();
    const bitrate = Number(extra.bitrate || t.bitrate || 0);
    const sr = Number(extra.sample_rate || t.sample_rate || 0);
    const depth = Number(extra.bit_depth || t.bit_depth || 0);
    if (!fmt && !bitrate && !sr) return null;
    const parts = [];
    if (fmt) parts.push(fmt);
    const khz = sr ? `${(sr / 1000).toFixed(sr % 1000 ? 1 : 0)} kHz` : "";
    const lossless = LOSSLESS.has(fmt);
    if (lossless && depth) parts.push(`${depth}-bit${khz ? " / " + khz : ""}`);
    else {
      if (bitrate) parts.push(`${Math.round(bitrate / 1000)} kbps`);
      if (khz) parts.push(khz);
    }
    const hires = depth > 16 || sr > 48000;
    // short form for narrow rows: "FLAC 24/96", "MP3 320"
    let short = fmt;
    if (lossless && depth) short += ` ${depth}/${sr ? Math.round(sr / 100) / 10 : ""}`.replace(/\/$/, "");
    else if (bitrate) short += ` ${Math.round(bitrate / 1000)}`;
    return { text: parts.join(" · "), short: short.trim(), hires, lossless };
  }
  function qualityBadgeHtml(t, cls) {
    const q = qualityOf(t);
    if (!q) return "";
    const label = window.DISCO_MOBILE ? q.short : `${q.hires ? "HI-RES · " : ""}${q.text}`;
    return `<span class="${cls} ${q.hires ? "hires" : q.lossless ? "lossless" : ""}" title="${escapeHtml((q.hires ? "HI-RES · " : "") + q.text)}">${escapeHtml(label)}</span>`;
  }
  function renderNpQuality() {
    const el = $("np-quality");
    if (!el) return;
    const t = state.current_track;
    const q = qualityOf(t);
    if (!q) {
      el.classList.add("hidden");
    } else {
      el.className = `quality-badge ${q.hires ? "hires" : q.lossless ? "lossless" : ""}`;
      el.textContent = `${q.hires ? "HI-RES · " : ""}${q.text}`;
    }
    // fill in what the library scan did not know (sample rate / bit depth) once per track
    if (t && !audioInfoCache.has(t.id) && (!t.sample_rate || !t.format)) {
      audioInfoCache.set(t.id, {});
      api.get_audio_info(t.id).then((info) => {
        if (info && info.ok !== false) {
          audioInfoCache.set(t.id, info);
          if (state.current_track && state.current_track.id === t.id) renderNpQuality();
        }
      });
    }
  }

  // ---- Perfect Slow: 0.90x, speed and pitch linked, manual controls locked ----
  function renderPerfectSlow() {
    const on = Boolean(state.config.perfect_slow);
    const big = $("btn-perfect-slow");
    if (big) {
      big.classList.toggle("on", on);
      big.setAttribute("aria-pressed", String(on));
      big.querySelector(".ps-state").textContent = on ? "ON" : "OFF";
    }
    const chip = $("np-perfect-slow");
    if (chip) chip.classList.toggle("on", on);
    const manual = $("sp-manual");
    if (manual) {
      manual.classList.toggle("locked", on);
      manual.querySelectorAll("input, button").forEach((el) => {
        el.disabled = on || (el.id === "sp-pitch-slider" && Boolean(state.config.link_speed_pitch));
      });
    }
    const note = $("ps-lock-note");
    if (note) note.classList.toggle("hidden", !on);
    document.body.classList.toggle("perfect-slow-on", on);
  }
  async function togglePerfectSlow() {
    const on = !state.config.perfect_slow;
    let target;
    if (on) {
      savePrefs({
        ps_prev: {
          speed: Number(state.config.speed ?? 1),
          pitch: Number(state.config.pitch_semitones ?? 0),
          linked: Boolean(state.config.link_speed_pitch),
        },
      });
      target = { speed: 0.9, pitch: 0, linked: true };
    } else {
      const prev = state.ui.ps_prev || {};
      const wasSlow = Math.abs(Number(prev.speed) - 0.9) < 0.001 && prev.linked;
      target = wasSlow || prev.speed === undefined ? { speed: 1, pitch: 0, linked: false } : prev;
    }
    const res = await api.set_speed_pitch(target.speed, target.pitch, target.linked);
    if (res.ok === false) return showToast(res.error || "No se pudo aplicar Perfect Slow");
    await api.set_option("perfect_slow", on);
    state.config.perfect_slow = on;
    state.config.speed = res.speed;
    state.config.pitch_semitones = res.pitch_semitones;
    state.config.link_speed_pitch = res.link_speed_pitch;
    renderEffectsAndSpeed();
    renderPerfectSlow();
    updateSidebarBadges();
    showToast(on ? "Perfect Slow activado · 0.90x" : "Perfect Slow desactivado", 1600);
  }

  // ---- Sortable lists that work with mouse AND finger ----
  // HTML5 drag & drop never fires on touch screens (Android), so lists are
  // reordered with pointer events on a handle instead.
  function makeSortable(list, itemSel, handleSel, onMove) {
    let drag = null;
    const items = () => [...list.querySelectorAll(itemSel)];
    const clearMarks = () => list.querySelectorAll(".drag-over-top,.drag-over-bottom,.dragging").forEach((r) => r.classList.remove("drag-over-top", "drag-over-bottom", "dragging"));
    function targetFor(y) {
      const all = items();
      for (let i = 0; i < all.length; i++) {
        const r = all[i].getBoundingClientRect();
        if (y < r.top + r.height / 2) return { index: i, el: all[i], after: false };
      }
      return all.length ? { index: all.length - 1, el: all[all.length - 1], after: true } : null;
    }
    function autoScroll(y) {
      const scroller = document.querySelector(".main-stage") || document.scrollingElement;
      const edge = 70;
      if (y < edge) scroller.scrollBy(0, -12);
      else if (y > window.innerHeight - edge) scroller.scrollBy(0, 12);
    }
    list.addEventListener("pointerdown", (e) => {
      const handle = e.target.closest(handleSel);
      if (!handle || !list.contains(handle)) return;
      const item = handle.closest(itemSel);
      if (!item) return;
      e.preventDefault();
      drag = { from: items().indexOf(item), item, id: e.pointerId, target: null };
      item.classList.add("dragging");
      try {
        handle.setPointerCapture(e.pointerId);
      } catch (err) {
        /* ignore */
      }
    });
    list.addEventListener("pointermove", (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      e.preventDefault();
      autoScroll(e.clientY);
      const t = targetFor(e.clientY);
      list.querySelectorAll(".drag-over-top,.drag-over-bottom").forEach((r) => r.classList.remove("drag-over-top", "drag-over-bottom"));
      if (t && t.el !== drag.item) t.el.classList.add(t.after ? "drag-over-bottom" : "drag-over-top");
      drag.target = t;
    });
    const finish = (e) => {
      if (!drag || (e && e.pointerId !== drag.id)) return;
      const d = drag;
      drag = null;
      clearMarks();
      if (!d.target) return;
      let to = d.target.index + (d.target.after ? 1 : 0);
      if (d.from < to) to -= 1;
      if (to !== d.from && to >= 0) onMove(d.from, to);
    };
    list.addEventListener("pointerup", finish);
    list.addEventListener("pointercancel", () => {
      drag = null;
      clearMarks();
    });
  }

  // ---- Queue view (drag & drop) ----
  let queueLoading = false;
  async function loadQueue(scrollToCurrent) {
    if (queueLoading) return;
    queueLoading = true;
    try {
      const res = await api.get_queue();
      if (res.ok === false) return;
      state.queue_items = res.items || [];
      state.queue_current = res.current_index ?? -1;
      renderQueue();
      if (scrollToCurrent) scrollQueueToCurrent();
    } finally {
      queueLoading = false;
    }
  }

  function scrollQueueToCurrent() {
    const row = document.querySelector("#queue-list .queue-row-full.playing");
    if (row) row.scrollIntoView({ block: "center" });
  }

  function renderQueue() {
    const el = $("queue-list");
    const items = state.queue_items;
    const cur = state.queue_current;
    const remaining = items.filter((it) => it.index > cur);
    const left = remaining.reduce((acc, it) => acc + (it.duration || 0), 0);
    $("queue-count-label").textContent = items.length
      ? `${items.length} pistas • quedan ${remaining.length} (${fmtTime(left)}) • arrastra para reordenar`
      : "La cola está vacía. Reproduce una pista, álbum o carpeta.";
    if (!items.length) {
      el.innerHTML = "";
      return;
    }
    el.innerHTML = items
      .map((q) => {
        const cls = q.index === cur ? "playing" : q.index < cur ? "past" : "";
        const thumb = `<div class="q-case"><div class="q-case-art">${
          q.cover_url ? `<img src="${escapeHtml(q.cover_url)}" loading="lazy" alt="" />` : `<span>♪</span>`
        }</div><img class="q-case-img" src="cd_case_black.png" alt="" draggable="false" /><div class="q-disc-clip"><img src="cd_disc.webp" alt="" draggable="false" /></div></div>`;
        return `
          <div class="track-row queue-row-full ${cls}" data-qindex="${q.index}" data-track-id="${escapeHtml(q.id)}">
            <div class="drag-handle" title="Arrastrar">⋮⋮</div>
            <div class="queue-num">${q.index + 1}</div>
            ${thumb}
            <div class="track-title-cell q-cell" title="${escapeHtml(q.title)}">
              <div class="q-title">${escapeHtml(q.title)}</div>
              <div class="q-sub"><span class="q-artist">${escapeHtml(q.artist)}</span>${qualityBadgeHtml(q, "q-badge")}</div>
            </div>
            <div class="track-sub-cell col-artist">${escapeHtml(q.artist)}</div>
            <div class="track-dur-cell">${fmtTime(q.duration)}</div>
            <button class="queue-remove" title="Quitar de la cola" ${q.index === cur ? "disabled" : ""}>×</button>
          </div>`;
      })
      .join("");
    fitQueueCases();
  }

  // the same perspective as the big CD case, computed once for the thumbnail size
  function fitQueueCases() {
    const el = $("queue-list");
    const box = el.querySelector(".q-case");
    if (!box || !box.clientWidth) return;
    const key = `${box.clientWidth}x${box.clientHeight}`;
    if (el.dataset.caseKey === key) return;
    el.dataset.caseKey = key;
    el.style.setProperty("--q-case-m", caseMatrix(box.clientWidth, box.clientHeight));
  }

  function bindQueueList() {
    const el = $("queue-list");
    el.addEventListener("click", async (e) => {
      if (e.target.closest(".drag-handle")) return;
      const row = e.target.closest(".queue-row-full");
      if (!row) return;
      const idx = Number(row.dataset.qindex);
      if (e.target.closest(".queue-remove")) {
        e.stopPropagation();
        const res = await api.queue_remove(idx);
        if (res.ok) applyQueueResult(res);
        else if (res.error) showToast(res.error);
        return;
      }
      handlePlayResult(await api.queue_play_index(idx));
    });
    makeSortable(el, ".queue-row-full", ".drag-handle", async (from, to) => {
      const rows = [...el.querySelectorAll(".queue-row-full")];
      const f = Number(rows[from].dataset.qindex);
      const t = Number(rows[to].dataset.qindex);
      const res = await api.queue_move(f, t);
      if (res.ok) applyQueueResult(res);
      else renderQueue();
    });
  }

  function applyQueueResult(res) {
    if (res.items) {
      state.queue_items = res.items;
      state.queue_current = res.current_index ?? state.queue_current;
      renderQueue();
    }
    // force the tick to refresh "a continuación"
    state.queue_version = -1;
  }

  function renderAlbumsGrid() {
    const grid = $("albums-grid");
    const q = searchQuery();
    $("albums-count-label").textContent = q
      ? `${state.albums.length} álbum${state.albums.length === 1 ? "" : "es"} para «${q}»`
      : `${state.albums.length} álbumes detectados automáticamente`;
    if (!state.albums.length) {
      grid.innerHTML = q
        ? `<div class="view-subtitle">Ningún álbum coincide con «${escapeHtml(q)}».</div>`
        : `<div class="view-subtitle">No hay álbumes aún. Escanea tus carpetas de música.</div>`;
      return;
    }
    grid.innerHTML = state.albums
      .map(
        (a) => `
        <div class="album-card" data-album-id="${escapeHtml(a.album_id)}">
          <div class="album-art-wrap">
            ${
              a.cover_url
                ? `<img src="${escapeHtml(a.cover_url)}" loading="lazy" alt="" />`
                : `<div class="mosaic-tile-fallback">♫</div>`
            }
          </div>
          <div class="album-name">${escapeHtml(a.album)}</div>
          <div class="album-artist">${escapeHtml(a.artist)}</div>
          <div class="album-count">${a.track_count} pista${a.track_count === 1 ? "" : "s"}${a.year ? " • " + escapeHtml(a.year) : ""}</div>
        </div>`
      )
      .join("");

    grid.querySelectorAll(".album-card").forEach((card) => {
      card.addEventListener("click", () => openAlbumDetail(card.dataset.albumId));
    });
  }

  function openAlbumDetail(albumId) {
    const alb = state.allAlbums.find((a) => a.album_id === albumId) || state.albums.find((a) => a.album_id === albumId);
    if (!alb) return;
    state.active_album = alb;
    $("albums-grid").classList.add("hidden");
    $("album-detail-panel").classList.remove("hidden");

    $("ad-cover").src = alb.cover_url || "";
    $("ad-cover").style.visibility = alb.cover_url ? "visible" : "hidden";
    $("ad-artist").textContent = alb.artist;
    $("ad-title").textContent = alb.album;
    $("ad-meta").textContent = `${alb.track_count} pistas • ${fmtTime(alb.total_duration)}${alb.year ? " • " + alb.year : ""}`;

    // in album order (disc / track), the same order it will play in
    const byId = new Map(state.allTracks.map((t) => [t.id, t]));
    const albTracks = alb.track_ids.map((id) => byId.get(id)).filter(Boolean);
    renderTracksList($("ad-tracks"), albTracks, alb.track_ids);
  }

  function renderPinsAndHistory() {
    const pinsEl = $("pins-mosaic");
    if (!state.pins.length) {
      pinsEl.innerHTML = `<div class="view-subtitle">Fija álbumes desde la pestaña "álbumes" para verlos aquí.</div>`;
    } else {
      pinsEl.innerHTML = state.pins
        .map((p) => {
          const it = p.item;
          const title = p.type === "album" ? it.album : it.title;
          const img = it.cover_url
            ? `<img src="${escapeHtml(it.cover_url)}" loading="lazy" alt="" />`
            : `<div class="mosaic-tile-fallback">♫</div>`;
          return `
            <div class="mosaic-tile" data-pin-type="${p.type}" data-pin-id="${p.type === "album" ? it.album_id : it.id}">
              ${img}
              <div class="mosaic-caption">${escapeHtml(title)}</div>
            </div>`;
        })
        .join("");

      pinsEl.querySelectorAll(".mosaic-tile").forEach((tile) => {
        tile.addEventListener("click", async () => {
          if (tile.dataset.pinType === "album") {
            const res = await api.play_album(tile.dataset.pinId, 0);
            handlePlayResult(res);
          } else {
            playTrack(tile.dataset.pinId);
          }
        });
      });
    }

    const favEl = $("favs-mosaic");
    const favs = state.allTracks.filter((t) => t.is_favorite);
    if (!favs.length) {
      favEl.innerHTML = `<div class="view-subtitle">Marca canciones con ♥ y aparecerán aquí.</div>`;
    } else {
      favEl.innerHTML = favs
        .map((t) => {
          const img = t.cover_url
            ? `<img src="${escapeHtml(t.cover_url)}" loading="lazy" alt="" />`
            : `<div class="mosaic-tile-fallback">♪</div>`;
          return `
            <div class="mosaic-tile fav-tile" data-track-id="${escapeHtml(t.id)}">
              ${img}
              <span class="fav-heart" aria-hidden="true">♥</span>
              <div class="mosaic-caption">${escapeHtml(t.title)}</div>
            </div>`;
        })
        .join("");
      favEl.querySelectorAll(".mosaic-tile").forEach((tile) => {
        tile.addEventListener("click", () => playTrack(tile.dataset.trackId, favs.map((f) => f.id)));
      });
    }

    const histEl = $("history-mosaic");
    if (!state.history.length) {
      histEl.innerHTML = `<div class="view-subtitle">Tu historial aparecerá conforme reproduzcas música.</div>`;
    } else {
      histEl.innerHTML = state.history
        .map((t) => {
          const img = t.cover_url
            ? `<img src="${escapeHtml(t.cover_url)}" loading="lazy" alt="" />`
            : `<div class="mosaic-tile-fallback">♪</div>`;
          return `
            <div class="mosaic-tile" data-track-id="${escapeHtml(t.id)}">
              ${img}
              <div class="mosaic-caption">${escapeHtml(t.title)}</div>
            </div>`;
        })
        .join("");
      histEl.querySelectorAll(".mosaic-tile").forEach((tile) => {
        tile.addEventListener("click", () => playTrack(tile.dataset.trackId));
      });
    }
  }

  function renderFoldersView() {
    const rootsEl = $("folders-roots-list");
    if (!state.folders.length) {
      rootsEl.innerHTML = `<div class="view-subtitle">No hay carpetas configuradas. Presiona "+ Agregar carpeta".</div>`;
    } else {
      rootsEl.innerHTML = state.folders
        .map(
          (f) => `
          <div class="folder-root-row">
            <div>
              <div class="folder-path">${escapeHtml(f.label || f.path)}</div>
              <div class="folder-meta">${f.track_count} pistas${f.exists ? "" : " (carpeta no encontrada)"}</div>
            </div>
            <div class="folder-controls">
              <label class="disco-switch">
                <input type="checkbox" class="folder-toggle-cb" data-path="${escapeHtml(f.path)}" ${f.enabled ? "checked" : ""} />
                <span class="switch-slider"></span>
              </label>
              <button class="disco-btn folder-remove-btn ${f.removable === false ? "hidden" : ""}" data-path="${escapeHtml(f.path)}">Quitar</button>
            </div>
          </div>`
        )
        .join("");

      rootsEl.querySelectorAll(".folder-toggle-cb").forEach((cb) => {
        cb.addEventListener("change", async () => {
          const snap = await api.toggle_music_folder(cb.dataset.path, cb.checked);
          applyLibrarySnapshot(snap);
        });
      });
      rootsEl.querySelectorAll(".folder-remove-btn").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const snap = await api.remove_music_folder(btn.dataset.path);
          applyLibrarySnapshot(snap);
          showToast("Carpeta removida");
        });
      });
    }

    const treeEl = $("folder-tree-grid");
    if (!state.folder_tree.length) {
      treeEl.innerHTML = `<div class="view-subtitle">No hay carpetas con audio todavía.</div>`;
      return;
    }
    const totals = {};
    state.allTracks.forEach((t) => (totals[t.folder] = (totals[t.folder] || 0) + Number(t.duration || 0)));
    treeEl.innerHTML = state.folder_tree
      .map(
        (ft) => `
        <div class="folder-row ${state.active_folder === ft.folder ? "active" : ""}" data-folder="${escapeHtml(ft.folder)}">
          <button class="folder-play disco-circle-btn sm" title="Reproducir carpeta" data-play-folder="${escapeHtml(ft.folder)}">
            <svg viewBox="0 0 24 24" fill="currentColor"><polygon points="8,5 19,12 8,19"></polygon></svg>
          </button>
          <div class="folder-row-text">
            <div class="folder-row-name">${escapeHtml(ft.name)}</div>
            <div class="folder-row-path">${escapeHtml(ft.folder)}</div>
          </div>
          <div class="folder-row-meta">${ft.track_count} pistas<br />${fmtTime(totals[ft.folder] || 0)}</div>
          <div class="folder-row-chevron">›</div>
        </div>`
      )
      .join("");

    treeEl.querySelectorAll(".folder-row").forEach((row) => {
      row.addEventListener("click", (e) => {
        const playBtn = e.target.closest("[data-play-folder]");
        if (playBtn) {
          e.stopPropagation();
          const matches = state.allTracks.filter((t) => t.folder === playBtn.dataset.playFolder);
          if (matches.length) {
            playTrack(matches[0].id, matches.map((m) => m.id));
            showToast(`Reproduciendo carpeta: ${row.querySelector(".folder-row-name").textContent}`, 1800);
          }
          return;
        }
        selectSubfolder(row.dataset.folder);
      });
    });
  }

  function selectSubfolder(folderPath) {
    state.active_folder = folderPath;
    renderFoldersView();
    const matches = state.allTracks.filter((t) => t.folder === folderPath);
    $("selected-folder-title").textContent = folderPath;
    $("folder-tracks-wrap").classList.remove("hidden");
    renderTracksList($("folder-tracks-list"), matches, matches.map((m) => m.id));
  }

  // ---- Equalizer UI ----
  function renderEqualizer() {
    const cfg = state.config;
    const labels = state.presets.eq_labels || ["32", "64", "125", "250", "500", "1K", "2K", "4K", "8K", "16K"];
    const bands = cfg.eq_bands || new Array(10).fill(0);
    const preamp = Number(cfg.eq_preamp ?? 0);

    $("eq-enabled-toggle").checked = Boolean(cfg.eq_enabled);
    $("eq-preamp-slider").value = preamp;
    $("eq-preamp-val").textContent = `${preamp > 0 ? "+" : ""}${preamp.toFixed(1)} dB`;

    // Presets strip
    const allPresets = {
      ...(state.presets.eq || {}),
      ...(cfg.custom_eq_presets || {}),
    };
    const strip = $("eq-presets-strip");
    strip.innerHTML = Object.entries(allPresets)
      .map(
        ([id, p]) =>
          `<button class="chip-btn ${cfg.eq_preset === id ? "active" : ""}" data-eq-preset="${escapeHtml(id)}">${escapeHtml(p.name)}</button>`
      )
      .join("");
    strip.querySelectorAll(".chip-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const res = await api.apply_eq_preset(btn.dataset.eqPreset);
        if (res.ok) {
          state.config.eq_enabled = true;
          state.config.eq_preamp = res.preamp;
          state.config.eq_bands = res.bands;
          state.config.eq_preset = res.preset_id;
          renderEqualizer();
          updateSidebarBadges();
        }
      });
    });

    const grid = $("eq-bands-grid");
    grid.innerHTML = bands
      .map(
        (val, idx) => `
        <div class="eq-band-col">
          <div class="eq-val" id="eq-val-${idx}">${val > 0 ? "+" : ""}${Number(val).toFixed(1)}</div>
          <input type="range" min="-12" max="12" step="0.5" value="${val}" orient="vertical" class="eq-vertical-slider eq-band-slider" data-band="${idx}" />
          <div class="eq-freq-label">${labels[idx]}</div>
        </div>`
      )
      .join("");

    grid.querySelectorAll(".eq-band-slider").forEach((sl) => {
      sl.addEventListener("input", () => {
        const idx = Number(sl.dataset.band);
        const val = Number(sl.value);
        state.config.eq_bands[idx] = val;
        state.config.eq_preset = "custom";
        $(`eq-val-${idx}`).textContent = `${val > 0 ? "+" : ""}${val.toFixed(1)}`;
        drawEqCurve();
        pushEqToBackend();
      });
    });

    drawEqCurve();
  }

  function drawEqCurve() {
    const svg = $("eq-curve-svg");
    const bands = state.config.eq_bands || new Array(10).fill(0);
    const pts = bands.map((val, i) => {
      const x = (i / 9) * 1000;
      const y = 100 - (val / 12) * 86;
      return [x, y];
    });
    let d = `M ${pts[0][0]} ${pts[0][1]}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const mx = (pts[i][0] + pts[i + 1][0]) / 2;
      const my = (pts[i][1] + pts[i + 1][1]) / 2;
      d += ` Q ${pts[i][0]} ${pts[i][1]} ${mx} ${my}`;
    }
    const last = pts[pts.length - 1];
    d += ` T ${last[0]} ${last[1]}`;

    svg.innerHTML = `
      <defs>
        <linearGradient id="eqGrad" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stop-color="var(--accent-1)" />
          <stop offset="100%" stop-color="var(--accent-2)" />
        </linearGradient>
      </defs>
      <line x1="0" y1="100" x2="1000" y2="100" stroke="rgba(255,255,255,0.12)" stroke-dasharray="4 4" />
      <path d="${d}" fill="none" stroke="url(#eqGrad)" stroke-width="3" />
    `;
  }

  // dragging a band sent dozens of calls per second (each one also wrote config.json)
  const sendEqThrottled = throttle(() => {
    api.set_eq(
      Boolean(state.config.eq_enabled),
      Number(state.config.eq_preamp ?? 0),
      state.config.eq_bands,
      state.config.eq_preset || "custom"
    );
  }, 60);
  function pushEqToBackend() {
    sendEqThrottled();
    updateSidebarBadges();
  }

  // ---- Room Effects & Speed/Pitch ----
  function renderEffectsAndSpeed() {
    const cfg = state.config;
    const rooms = state.presets.room || {};
    const curRoom = cfg.room_preset || "none";
    const rp = cfg.room_params || rooms[curRoom] || {};

    const grid = $("room-presets-grid");
    grid.innerHTML = Object.entries(rooms)
      .map(
        ([id, r]) => `
        <button class="room-card ${curRoom === id ? "active" : ""}" data-room="${escapeHtml(id)}">
          <div class="room-card-name">${escapeHtml(r.name)}</div>
          <div class="room-card-desc">${escapeHtml(r.description)}</div>
        </button>`
      )
      .join("");

    grid.querySelectorAll(".room-card").forEach((card) => {
      card.addEventListener("click", async () => {
        const res = await api.set_room_effect(card.dataset.room, null);
        state.config.room_preset = res.room_preset;
        state.config.room_params = res.room_params;
        renderEffectsAndSpeed();
        updateSidebarBadges();
      });
    });

    $("fx-room-size").value = rp.room_size ?? 0;
    $("fx-room-val").textContent = `${Math.round((rp.room_size ?? 0) * 100)}%`;
    $("fx-wet-level").value = rp.wet_level ?? 0;
    $("fx-wet-val").textContent = `${Math.round((rp.wet_level ?? 0) * 100)}%`;
    $("fx-damping").value = rp.damping ?? 0.5;
    $("fx-damp-val").textContent = `${Math.round((rp.damping ?? 0.5) * 100)}%`;
    $("fx-delay-mix").value = rp.delay_mix ?? 0;
    $("fx-delay-val").textContent = `${Math.round((rp.delay_mix ?? 0) * 100)}%`;

    const speed = Number(cfg.speed ?? 1.0);
    const pitch = Number(cfg.pitch_semitones ?? 0.0);
    const linked = Boolean(cfg.link_speed_pitch);

    $("sp-speed-slider").value = speed;
    $("sp-speed-val").textContent = `${speed.toFixed(2)}x`;
    $("sp-pitch-slider").value = pitch;
    const pitchDesc = pitch === 0 ? "Normal" : pitch > 0 ? "Agudo" : "Grave";
    $("sp-pitch-val").textContent = `${pitch > 0 ? "+" : ""}${pitch.toFixed(1)} st (${pitchDesc})`;
    $("sp-link-toggle").checked = linked;
    $("sp-pitch-slider").disabled = linked;
    renderPerfectSlow();

    document.querySelectorAll("#speed-pills .chip-btn").forEach((b) => {
      b.classList.toggle("active", Math.abs(Number(b.dataset.speed) - speed) < 0.01);
    });
    document.querySelectorAll("#pitch-pills .chip-btn").forEach((b) => {
      b.classList.toggle("active", Math.abs(Number(b.dataset.pitch) - pitch) < 0.01);
    });
  }

  async function pushRoomSliders() {
    const cur = state.config.room_params || {};
    const patch = {
      ...cur,
      room_size: Number($("fx-room-size").value),
      wet_level: Number($("fx-wet-level").value),
      damping: Number($("fx-damping").value),
      delay_mix: Number($("fx-delay-mix").value),
      delay_seconds: Number($("fx-delay-mix").value) > 0.01 ? Math.max(0.035, Number(cur.delay_seconds || 0.05)) : 0.0,
    };
    const res = await api.set_room_effect(state.config.room_preset || "custom", patch);
    state.config.room_params = res.room_params;
    $("fx-room-val").textContent = `${Math.round(patch.room_size * 100)}%`;
    $("fx-wet-val").textContent = `${Math.round(patch.wet_level * 100)}%`;
    $("fx-damp-val").textContent = `${Math.round(patch.damping * 100)}%`;
    $("fx-delay-val").textContent = `${Math.round(patch.delay_mix * 100)}%`;
  }

  // Dragging a slider fired dozens of engine resets per second; now labels update
  // instantly and the engine gets one call at the end of the gesture.
  let spTimer = null;
  function pushSpeedPitch() {
    if (state.config.perfect_slow) return renderEffectsAndSpeed();
    const speed = Number($("sp-speed-slider").value);
    const pitch = Number($("sp-pitch-slider").value);
    $("sp-speed-val").textContent = `${speed.toFixed(2)}x`;
    const pitchDesc = pitch === 0 ? "Normal" : pitch > 0 ? "Agudo" : "Grave";
    $("sp-pitch-val").textContent = `${pitch > 0 ? "+" : ""}${pitch.toFixed(1)} st (${pitchDesc})`;
    $("sp-pitch-slider").disabled = $("sp-link-toggle").checked;
    clearTimeout(spTimer);
    spTimer = setTimeout(commitSpeedPitch, 220);
  }

  async function commitSpeedPitch() {
    const speed = Number($("sp-speed-slider").value);
    const pitch = Number($("sp-pitch-slider").value);
    const linked = $("sp-link-toggle").checked;
    const res = await api.set_speed_pitch(speed, pitch, linked);
    if (res.ok === false) {
      showToast(res.error || "No se pudo aplicar el efecto");
      return;
    }
    state.config.speed = res.speed;
    state.config.pitch_semitones = res.pitch_semitones;
    state.config.link_speed_pitch = res.link_speed_pitch;
    renderEffectsAndSpeed();
    updateSidebarBadges();
  }

  // ---- Themes ----
  function renderThemes() {
    const grid = $("themes-grid");
    const themes = { ...(state.presets.themes || {}) };
    if (state.ui.custom_palette) themes.custom = { ...state.ui.custom_palette, name: "Mi color" };
    const cur = state.config.theme || "disco_classic";
    grid.innerHTML = Object.entries(themes)
      .map(
        ([id, t]) => `
        <div class="theme-card ${cur === id ? "active" : ""}" data-theme="${escapeHtml(id)}">
          <div class="theme-swatch" style="background-image: linear-gradient(125deg, ${t.primary}, ${t.secondary}, ${t.tertiary});"></div>
          <div class="theme-name">${escapeHtml(t.name)}</div>
        </div>`
      )
      .join("");
    grid.querySelectorAll(".theme-card").forEach((card) => {
      card.addEventListener("click", async () => {
        const res = await api.set_theme(card.dataset.theme, null);
        state.config.theme = res.theme;
        state.dynamic_palette = res.dynamic_palette;
        applyTheme(res.theme, state.config.animated_bg, state.dynamic_palette);
      });
    });
  }

  // ---- Cover Art Modal (one song at a time, stored only in the app) ----
  function trackById(id) {
    if (state.current_track && state.current_track.id === id) return state.current_track;
    return state.allTracks.find((t) => t.id === id) || (state.queue_items || []).find((t) => t.id === id) || null;
  }

  async function openCoverModal({ track_id = null }) {
    if (!track_id) return;
    const t = trackById(track_id) || {};
    state.cover_target = { track_id, album_id: null };
    $("cov-q-title").value = t.title || "";
    $("cov-q-artist").value = /desconocido/i.test(t.artist || "") ? "" : t.artist || "";
    $("cov-q-album").value = /desconocido|singles|archivos abiertos/i.test(t.album || "") ? "" : t.album || "";
    $("cover-modal-reset").classList.toggle("hidden", !t.user_cover);
    $("cover-modal").classList.remove("hidden");
    runCoverSearch(null);
  }

  async function runCoverSearch(query) {
    const target = state.cover_target.track_id;
    const grid = $("cover-results-grid");
    grid.innerHTML = `<div class="view-subtitle">${query ? "Buscando lo que escribiste…" : "Buscando automáticamente con los datos de la canción…"}</div>`;
    const res = await api.search_online_covers(target, null, query);
    if (state.cover_target.track_id !== target) return;
    const items = (res && res.results) || [];
    if (res.ok === false || !items.length) {
      grid.innerHTML = `<div class="view-subtitle">${escapeHtml(
        (res && res.error) || "No encontré carátulas."
      )} Prueba escribiendo el nombre de la canción, del artista o del álbum.</div>`;
      return;
    }
    grid.innerHTML = items
      .map(
        (item) => `
        <div class="cover-result-card" data-url="${escapeHtml(item.url)}">
          <img src="${escapeHtml(item.thumb_url || item.url)}" alt="" />
          <div class="cover-result-label">${escapeHtml(item.album || item.artist)}</div>
          <div class="cover-result-src">${escapeHtml(item.artist ? item.artist + " · " : "")}${escapeHtml(item.source)}</div>
        </div>`
      )
      .join("");
    grid.querySelectorAll(".cover-result-card").forEach((card) => {
      card.addEventListener("click", async () => {
        showToast("Guardando carátula…");
        const r = await api.assign_online_cover(card.dataset.url, state.cover_target.track_id, null, false);
        await afterCoverChange(r, "Carátula guardada para esta canción");
      });
    });
  }

  async function afterCoverChange(r, msg) {
    if (!r || !r.ok) {
      if (r && !r.cancelled) showToast(r.error || "No se pudo cambiar la carátula");
      return;
    }
    $("cover-modal").classList.add("hidden");
    if (r.dynamic_palette) state.dynamic_palette = r.dynamic_palette;
    const snap = await api.get_library_snapshot("");
    applyLibrarySnapshot(snap);
    if (state.active_view === "queue") loadQueue(false);
    state.queue_version = -1;
    showToast(msg);
  }

  // ---- Lyrics: karaoke that takes the place of the CD case ----
  const lyr = { on: false, trackId: null, data: null, mode: "none", lines: [], cur: -2, status: "idle", lastDraw: 0, posAt: 0, pos: 0 };

  function setLyricsMode(on, save = true) {
    lyr.on = Boolean(on);
    document.body.classList.toggle("lyrics-on", lyr.on);
    $("lyrics-panel").classList.toggle("hidden", !lyr.on);
    $("np-lyrics-btn").classList.toggle("active", lyr.on);
    $("np-lyrics-btn").setAttribute("aria-pressed", String(lyr.on));
    if (save) savePrefs({ lyrics_on: lyr.on });
    if (lyr.on) {
      loadLyricsFor(state.current_track);
      requestAnimationFrame(() => updateLyrics(performance.now(), true));
      wakeVisualizers();
    } else {
      requestAnimationFrame(fitCdArt);
    }
  }

  function lyricsMessage(text, withButton) {
    $("lyrics-viewport").classList.add("hidden");
    $("lyrics-empty").classList.remove("hidden");
    $("lyrics-empty-text").textContent = text;
    $("lyrics-search-btn").classList.toggle("hidden", !withButton);
    $("lyrics-src").textContent = "";
    $("lyrics-manual-btn").classList.toggle("hidden", !withButton);
  }

  async function loadLyricsFor(t, force = false) {
    if (!t) {
      lyr.trackId = null;
      lyr.data = null;
      lyricsMessage("Reproduce una canción para ver su letra.", false);
      return;
    }
    if (!force && lyr.trackId === t.id && lyr.status !== "idle") return;
    lyr.trackId = t.id;
    lyr.data = null;
    lyr.status = "loading";
    lyricsMessage("Buscando la letra…", false);
    $("lyrics-empty").classList.add("loading");
    let res = await api.get_lyrics(t.id);
    if (lyr.trackId !== t.id) return;
    if (!(res && res.lyrics)) res = await api.auto_lyrics(t.id); // automatic search
    if (lyr.trackId !== t.id) return;
    $("lyrics-empty").classList.remove("loading");
    if (res && res.lyrics) {
      showLyrics(res.lyrics);
    } else {
      lyr.status = "none";
      lyricsMessage(
        res && res.ok === false ? res.error || "No se pudo buscar la letra." : "No encontré la letra automáticamente.",
        true
      );
    }
  }

  // estimated time a line takes to sing (LRC only gives where each line starts)
  function lineSpan(line, next) {
    const est = 1.1 + line.text.length * 0.085;
    return Math.max(0.6, Math.min(next ? next.t - line.t : est, est));
  }

  // Build the karaoke rows: real lines plus "instrumental" rows for the intro, empty LRC
  // lines and long silences, so the singer always knows when the next part starts.
  function buildLyricRows(synced, duration) {
    const raw = synced
      .map(([time, text]) => ({ t: Number(time) || 0, text: String(text || "").trim() }))
      .sort((x, y) => x.t - y.t);
    const rows = [];
    const first = raw.find((r) => r.text);
    if (first && first.t > 3.5) rows.push({ t: 0, end: first.t, gap: true, label: "Intro" });
    raw.forEach((line, i) => {
      const next = raw[i + 1];
      if (!line.text) {
        const end = next ? next.t : duration || line.t + 8;
        if (end - line.t >= 2.5) rows.push({ t: line.t, end, gap: true, label: next ? "Instrumental" : "Final" });
        return;
      }
      const backing = /^\(.*\)$/.test(line.text);
      rows.push({ t: line.t, text: backing ? line.text.slice(1, -1).trim() : line.text, backing });
      const sung = line.t + lineSpan(line, next);
      const until = next ? next.t : duration || 0;
      if (next && next.text && until - sung >= 6) rows.push({ t: sung + 0.4, end: until, gap: true, label: "Instrumental" });
      if (!next && until - sung >= 8) rows.push({ t: sung + 0.6, end: until, gap: true, label: "Final" });
    });
    return rows;
  }

  function gapRowHtml(row, i) {
    return `<div class="lyr-line lyr-gap" data-i="${i}">
      <span class="gap-dots"><i></i><i></i><i></i></span>
      <span class="gap-label">♪ ${escapeHtml(row.label)}</span>
    </div>`;
  }

  function showLyrics(data) {
    lyr.data = data;
    lyr.status = "ready";
    lyr.cur = -2;
    lyr.words = null;
    const synced = Array.isArray(data.synced) && data.synced.length > 0;
    lyr.mode = synced ? "synced" : data.plain ? "plain" : "none";
    if (lyr.mode === "none") {
      lyricsMessage(data.instrumental ? "Esta canción es instrumental ♪" : "La letra elegida está vacía.", true);
      return;
    }
    lyr.lines = synced
      ? buildLyricRows(data.synced, state.duration || (state.current_track && state.current_track.duration) || 0)
      : String(data.plain)
          .split(/\r?\n/)
          .map((text) => ({ t: 0, text: text.trim() }));
    $("lyrics-lines").className = `lyrics-lines ${lyr.mode}`;
    $("lyrics-lines").innerHTML = lyr.lines
      .map((l, i) =>
        l.gap
          ? gapRowHtml(l, i)
          : `<div class="lyr-line${l.backing ? " backing" : ""}${l.text ? "" : " blank"}" data-i="${i}">${l.text ? escapeHtml(l.text) : "&nbsp;"}</div>`
      )
      .join("");
    $("lyrics-empty").classList.add("hidden");
    $("lyrics-viewport").classList.remove("hidden");
    $("lyrics-manual-btn").classList.remove("hidden");
    $("lyrics-src").textContent = synced ? "KARAOKE · LRCLIB" : "LETRA · SIN SINCRONIZAR";
    requestAnimationFrame(() => updateLyrics(performance.now(), true));
    wakeVisualizers();
  }

  function livePosition(now) {
    if (!state.playing) return state.position;
    const rate = state.config.perfect_slow ? 0.9 : Number(state.config.speed || 1) || 1;
    return state.position + Math.min(1.2, Math.max(0, (now - (state.posAt || now)) / 1000)) * rate;
  }

  // The active line is split into words; the colour fills word after word, so a line that
  // wraps onto two rows is coloured row by row, the way it is sung.
  function activateWords(el, row) {
    const parts = row.text.split(/(\s+)/);
    let chars = 0;
    const words = [];
    el.innerHTML = parts
      .map((part) => {
        if (!part) return "";
        if (/^\s+$/.test(part)) return part;
        words.push({ from: chars, len: part.length });
        chars += part.length;
        return `<span class="w">${escapeHtml(part)}</span>`;
      })
      .join("");
    lyr.words = { el, list: words, total: Math.max(1, chars), spans: [...el.querySelectorAll(".w")], done: 0 };
  }
  function deactivateWords() {
    const w = lyr.words;
    if (w && w.el) w.el.textContent = lyr.lines[Number(w.el.dataset.i)].text;
    lyr.words = null;
  }

  function updateLyrics(now, force = false) {
    if (!lyr.on || lyr.status !== "ready" || !lyr.lines.length) return;
    if (state.active_view !== "now-playing" || document.hidden) return;
    if (!force && now - lyr.lastDraw < 33) return; // 30 fps is plenty for text
    lyr.lastDraw = now;
    const pos = livePosition(now);
    const linesEl = $("lyrics-lines");
    const vp = $("lyrics-viewport");
    if (lyr.mode === "plain") {
      // unsynced: glide through the text with the song
      const frac = state.duration > 0 ? Math.min(1, pos / state.duration) : 0;
      const maxY = Math.max(0, linesEl.scrollHeight - vp.clientHeight * 0.55);
      linesEl.style.transform = `translate3d(0, ${(vp.clientHeight * 0.3 - frac * maxY).toFixed(1)}px, 0)`;
      return;
    }
    let i = -1;
    let lo = 0;
    let hi = lyr.lines.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lyr.lines[mid].t <= pos + 0.05) {
        i = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    if (i !== lyr.cur || force) {
      if (i !== lyr.cur) deactivateWords();
      linesEl.querySelectorAll(".lyr-line.active, .lyr-line.near, .lyr-line.sung").forEach((n) => {
        n.classList.remove("active", "near");
      });
      lyr.cur = i;
      const focus = linesEl.children[Math.max(0, i)];
      for (let k = 0; k < linesEl.children.length; k++) linesEl.children[k].classList.toggle("sung", k < i);
      if (i >= 0 && focus) {
        focus.classList.add("active");
        const row = lyr.lines[i];
        if (!row.gap && row.text && !lyr.words) activateWords(focus, row);
      }
      [i - 1, i + 1].forEach((k) => linesEl.children[k] && linesEl.children[k].classList.add("near"));
      if (focus) {
        const y = vp.clientHeight * 0.42 - (focus.offsetTop + focus.offsetHeight / 2);
        linesEl.style.transform = `translate3d(0, ${y.toFixed(1)}px, 0)`;
      }
    }
    if (i < 0) return;
    const row = lyr.lines[i];
    const el = linesEl.children[i];
    if (!el) return;
    if (row.gap) {
      // dots light up one by one until the voice comes back in
      const p = Math.max(0, Math.min(1, (pos - row.t) / Math.max(0.5, row.end - row.t)));
      const lit = Math.min(3, Math.floor(p * 3.0001 + (row.end - pos < 0.25 ? 1 : 0)));
      if (el.dataset.lit !== String(lit)) {
        el.dataset.lit = String(lit);
        el.querySelectorAll(".gap-dots i").forEach((d, k) => d.classList.toggle("on", k < lit));
      }
      el.classList.toggle("soon", row.end - pos < 1.6 && row.label !== "Final");
      return;
    }
    const w = lyr.words;
    if (!w) return;
    let next = null;
    for (let k = i + 1; k < lyr.lines.length; k++) {
      next = lyr.lines[k];
      break;
    }
    const span = lineSpan(row, next && !next.gap ? next : next ? { t: next.t } : null);
    const sungChars = Math.max(0, Math.min(1, (pos - row.t) / span)) * w.total;
    for (let k = 0; k < w.list.length; k++) {
      const word = w.list[k];
      const f = Math.max(0, Math.min(1, (sungChars - word.from) / word.len));
      const v = `${(f * 100).toFixed(1)}%`;
      const sp = w.spans[k];
      if (sp && sp.style.getPropertyValue("--wp") !== v) sp.style.setProperty("--wp", v);
    }
  }

  async function openLyricsSearch() {
    const t = state.current_track;
    if (!t) return;
    $("lyr-q-title").value = (t.title || "").replace(/\s*[\(\[][^\)\]]*(official|video|audio|lyric|letra)[^\)\]]*[\)\]]/gi, "").trim();
    $("lyr-q-artist").value = /desconocido/i.test(t.artist || "") ? "" : t.artist || "";
    $("lyrics-modal").classList.remove("hidden");
    runLyricsSearch();
  }

  async function runLyricsSearch() {
    const t = state.current_track;
    if (!t) return;
    const box = $("lyrics-results");
    box.innerHTML = `<div class="view-subtitle">Buscando letras…</div>`;
    const res = await api.search_lyrics(t.id, $("lyr-q-title").value.trim(), $("lyr-q-artist").value.trim());
    const items = (res && res.results) || [];
    if (res.ok === false || !items.length) {
      box.innerHTML = `<div class="view-subtitle">${escapeHtml(
        (res && res.error) || "No encontré letras con esos datos."
      )} Revisa el nombre de la canción y del artista.</div>`;
      return;
    }
    box.innerHTML = items
      .map(
        (r) => `
        <button class="lyrics-result" data-id="${escapeHtml(String(r.lrclib_id))}">
          <span class="lr-top">
            <span class="lr-title">${escapeHtml(r.title)}</span>
            <span class="lr-badge ${r.synced ? "sync" : ""}">${r.instrumental ? "INSTRUMENTAL" : r.synced ? "KARAOKE" : "TEXTO"}</span>
          </span>
          <span class="lr-meta">${escapeHtml([r.artist, r.album, r.duration ? fmtTime(r.duration) : ""].filter(Boolean).join(" · "))}</span>
          <span class="lr-preview">${escapeHtml(r.preview || "")}</span>
        </button>`
      )
      .join("");
    box.querySelectorAll(".lyrics-result").forEach((b) =>
      b.addEventListener("click", async () => {
        const id = isNaN(Number(b.dataset.id)) ? b.dataset.id : Number(b.dataset.id);
        const r = await api.choose_lyrics(t.id, id);
        if (!r || !r.ok) {
          showToast((r && r.error) || "No se pudo guardar la letra");
          return;
        }
        $("lyrics-modal").classList.add("hidden");
        lyr.trackId = t.id;
        if (!lyr.on) setLyricsMode(true);
        showLyrics(r.lyrics);
        showToast("Letra guardada para esta canción");
      })
    );
  }

  // ---- Playback & Library Helpers ----
  function handlePlayResult(res) {
    if (!res || !res.ok) {
      // The current song keeps playing; we never switch the screen to a track that failed.
      if (res && res.error) showToast(res.error, 5000);
      return;
    }
    if (res.warning) showToast(res.warning, 4500);
    if (!res.current_track) {
      if (typeof res.playing === "boolean") {
        state.playing = res.playing;
        renderTransportControls();
      }
      return;
    }
    showNpError(null);
    state.current_track = res.current_track;
    state.queue_preview = res.queue_preview || [];
    state.dynamic_palette = res.dynamic_palette;
    if (res.queue_version !== undefined) state.queue_version = res.queue_version;
    state.playing = true;
    applyTheme(state.config.theme, state.config.animated_bg, state.dynamic_palette);
    renderNowPlaying();
    renderTransportControls();
    updatePlayingHighlight();
    if (res.library_changed) refreshLibrary();
  }

  async function refreshLibrary() {
    const snap = await api.get_library_snapshot("");
    if (snap && snap.ok !== false) applyLibrarySnapshot(snap);
  }

  async function playTrack(trackId, queueIds = null, keepQueue = false) {
    const res = await api.play_track(trackId, queueIds, keepQueue);
    handlePlayResult(res);
  }

  function applyLibrarySnapshot(snap) {
    if (!snap || snap.ok === false) return;
    setLibrary(snap.tracks, snap.albums);
    state.folders = snap.folders || [];
    state.folder_tree = snap.folder_tree || [];
    state.history = snap.history || [];
    state.pins = snap.pins || [];
    if (snap.current_track) state.current_track = snap.current_track;
    if (snap.dynamic_palette) state.dynamic_palette = snap.dynamic_palette;

    renderMainTracks();
    renderAlbumsGrid();
    renderPinsAndHistory();
    renderFoldersView();
    renderNowPlaying();
    applyTheme(state.config.theme, state.config.animated_bg, state.dynamic_palette);
    if (state.active_folder) {
      const matches = state.allTracks.filter((t) => t.folder === state.active_folder);
      renderTracksList($("folder-tracks-list"), matches, matches.map((m) => m.id));
    }
    if (state.active_album && !$("album-detail-panel").classList.contains("hidden")) {
      openAlbumDetail(state.active_album.album_id);
    }
  }

  // ---- Real-Time Visualizer ----
  // The engine analyses exactly what reaches the speakers (48 log bands, time-stamped by
  // output latency). Here we poll it ~30x/s and animate at the screen refresh rate with
  // fast attack / slow release and falling peak caps, so bars follow the music smoothly.
  const viz = {
    target: new Float32Array(48),
    shown: new Float32Array(48),
    peak: new Float32Array(48),
    peakHold: new Float32Array(48),
    inflight: false,
    lastPoll: 0,
    lastFrame: performance.now(),
    colors: null,
    colorsAt: 0,
  };

  function vizColors(now) {
    // in Tornasol mode the colours move all the time: re-read them often
    const every = window.DiscoHolo && window.DiscoHolo.active ? 90 : 500;
    if (!viz.colors || now - viz.colorsAt > every) {
      const cs = getComputedStyle(document.documentElement);
      viz.colors = {
        a1: cs.getPropertyValue("--accent-1").trim() || "#ff6a00",
        a2: cs.getPropertyValue("--accent-2").trim() || "#ec008c",
        a3: cs.getPropertyValue("--accent-3").trim() || "#8e2de2",
      };
      viz.colorsAt = now;
    }
    return viz.colors;
  }

  function pollSpectrum(now) {
    const wantNp = state.active_view === "now-playing" && state.ui.show_spectrum !== false;
    const wantBg = Boolean(state.config.animated_bg);
    if (!api || viz.inflight || document.hidden || (!wantNp && !wantBg)) return;
    if (!state.playing) {
      viz.target.fill(0);
      return;
    }
    if (now - viz.lastPoll < (window.DISCO_MOBILE ? 40 : 32)) return;
    viz.lastPoll = now;
    viz.inflight = true;
    api
      .get_spectrum()
      .then((arr) => {
        if (Array.isArray(arr)) {
          const n = Math.min(arr.length, viz.target.length);
          for (let i = 0; i < n; i++) viz.target[i] = arr[i];
        }
      })
      .finally(() => (viz.inflight = false));
  }

  function stepSpectrum(dt) {
    const up = 1 - Math.exp(-dt / 0.045);
    const down = 1 - Math.exp(-dt / 0.22);
    for (let i = 0; i < viz.shown.length; i++) {
      const t = viz.target[i];
      const v = viz.shown[i];
      viz.shown[i] = v + (t - v) * (t > v ? up : down);
      if (viz.shown[i] >= viz.peak[i]) {
        viz.peak[i] = viz.shown[i];
        viz.peakHold[i] = 0.35;
      } else if (viz.peakHold[i] > 0) {
        viz.peakHold[i] -= dt;
      } else {
        viz.peak[i] = Math.max(viz.shown[i], viz.peak[i] - dt * 0.55);
      }
    }
  }

  // Phones report 3x-4x pixel ratios; above 2x bars look identical but cost 2-4x more GPU.
  const MAX_DPR = 2;
  function fitCanvas(canvas, w, h, scale) {
    const dpr = scale || Math.min(MAX_DPR, window.devicePixelRatio || 1);
    const W = Math.max(1, Math.round(w * dpr));
    const H = Math.max(1, Math.round(h * dpr));
    if (canvas.width !== W || canvas.height !== H) {
      canvas.width = W;
      canvas.height = H;
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return ctx;
  }

  function roundBar(ctx, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x, y + h);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h);
    ctx.closePath();
    ctx.fill();
  }

  function drawNpSpectrum(c) {
    const canvas = $("np-spectrum");
    if (!canvas || state.active_view !== "now-playing" || state.ui.show_spectrum === false) return;
    const w = canvas.clientWidth || 320;
    const h = canvas.clientHeight || 70;
    const ctx = fitCanvas(canvas, w, h);
    ctx.clearRect(0, 0, w, h);
    const n = viz.shown.length;
    const gap = w > 360 ? 3 : 2;
    const bw = Math.max(1.5, (w - gap * (n - 1)) / n);
    const base = h * 0.74; // bars above, reflection below
    const grad = ctx.createLinearGradient(0, base, 0, 0);
    grad.addColorStop(0, c.a1);
    grad.addColorStop(0.6, c.a2);
    grad.addColorStop(1, c.a3);
    ctx.fillStyle = grad;
    for (let i = 0; i < n; i++) {
      const bh = Math.max(2, viz.shown[i] * (base - 3));
      roundBar(ctx, i * (bw + gap), base - bh, bw, bh, 2);
    }
    // reflection
    ctx.save();
    ctx.globalAlpha = 0.18;
    for (let i = 0; i < n; i++) {
      const rh = Math.min(h - base - 1, viz.shown[i] * (h - base));
      ctx.fillRect(i * (bw + gap), base + 2, bw, rh);
    }
    ctx.restore();
    // peak caps
    ctx.fillStyle = "rgba(255,255,255,0.85)";
    for (let i = 0; i < n; i++) {
      if (viz.peak[i] < 0.03) continue;
      ctx.fillRect(i * (bw + gap), base - Math.max(2, viz.peak[i] * (base - 3)) - 3, bw, 1.5);
    }
  }

  let bgLast = 0;
  let bgWasEmpty = false;
  function drawBgSpectrum(c, now, energy) {
    const canvas = $("bg-visualizer");
    if (!canvas) return;
    // soft glow: half resolution + 30 fps look the same and cost ~1/8 of the GPU work
    if (now - bgLast < 33) return;
    bgLast = now;
    // the canvas only covers the bottom 30% of the window (the glow never goes higher),
    // so the GPU no longer composites a full-screen layer on every frame
    const w = canvas.clientWidth || window.innerWidth;
    const h = canvas.clientHeight || window.innerHeight;
    if (!state.config.animated_bg || energy < 0.002) {
      if (!bgWasEmpty) {
        fitCanvas(canvas, w, h, 0.5).clearRect(0, 0, w, h);
        bgWasEmpty = true;
      }
      return;
    }
    bgWasEmpty = false;
    const ctx = fitCanvas(canvas, w, h, 0.5);
    ctx.clearRect(0, 0, w, h);
    // smooth glowing curve along the bottom instead of blocky rectangles
    const n = viz.shown.length;
    const maxH = Math.min(h * 0.95, window.innerHeight * 0.26);
    const pts = [];
    for (let i = 0; i < n; i++) pts.push([(i / (n - 1)) * w, h - viz.shown[i] * maxH]);
    const grad = ctx.createLinearGradient(0, h - maxH, 0, h);
    grad.addColorStop(0, c.a2 + "40");
    grad.addColorStop(1, c.a1 + "00");
    ctx.beginPath();
    ctx.moveTo(0, h);
    ctx.lineTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < n; i++) {
      const mx = (pts[i - 1][0] + pts[i][0]) / 2;
      const my = (pts[i - 1][1] + pts[i][1]) / 2;
      ctx.quadraticCurveTo(pts[i - 1][0], pts[i - 1][1], mx, my);
    }
    ctx.lineTo(w, pts[n - 1][1]);
    ctx.lineTo(w, h);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();
  }

  let npSpecWasEmpty = false;
  let vizRunning = false;
  function vizEnergy() {
    let e = 0;
    for (let i = 0; i < viz.shown.length; i++) e = Math.max(e, viz.shown[i], viz.peak[i]);
    return e;
  }
  let vizLastDraw = 0;
  function drawVisualizers(now) {
    now = now || performance.now();
    // 120 Hz phones: draw at most 60 times per second (same smoothness, half the GPU work)
    if (now - vizLastDraw < 15.5) {
      requestAnimationFrame(drawVisualizers);
      return;
    }
    vizLastDraw = now;
    const dt = Math.min(0.1, (now - viz.lastFrame) / 1000);
    viz.lastFrame = now;
    try {
      pollSpectrum(now);
      stepSpectrum(dt);
      if (!document.hidden) {
        const c = vizColors(now);
        const energy = vizEnergy();
        if (energy > 0.002 || !npSpecWasEmpty) {
          drawNpSpectrum(c);
          npSpecWasEmpty = energy <= 0.002;
        }
        drawBgSpectrum(c, now, energy);
        drawWave(now);
        if (lyr.on) updateLyrics(now);
      }
    } catch (err) {
      console.error(err);
    }
    // Nothing moving (paused, bars at rest, no drag): stop the loop until something changes
    if (!state.playing && vizEnergy() <= 0.002 && !wave.dragging && wave.hoverX === null && !(wave.peaks && now - wave.appear < 700)) {
      vizRunning = false;
      return;
    }
    requestAnimationFrame(drawVisualizers);
  }
  function wakeVisualizers() {
    if (vizRunning) return;
    vizRunning = true;
    viz.lastFrame = performance.now();
    requestAnimationFrame(drawVisualizers);
  }

  // ---- CD jewel case: album art projected into the case's front cover ----
  // Corners of the cover window inside cd_case_black.png (fractions of the image).
  const CD_QUAD = [
    [0.0908, 0.1059],
    [0.7406, 0.0306],
    [0.7406, 0.9718],
    [0.0908, 0.9012],
  ];
  function fitCdArt() {
    const stage = $("cd-stage");
    const art = $("cd-art");
    if (!stage || !art) return;
    if (!document.body.classList.contains("cover-cd")) {
      art.style.transform = "";
      return;
    }
    const W = stage.clientWidth;
    const H = stage.clientHeight;
    if (!W || !H) return;
    art.style.transform = caseMatrix(W, H);
  }
  function caseMatrix(W, H) {
    const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = CD_QUAD.map(([u, v]) => [u * W, v * H]);
    const S = 100;
    const dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3;
    const dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3;
    const det = dx1 * dy2 - dx2 * dy1;
    const g = (dx3 * dy2 - dx2 * dy3) / det;
    const h = (dx1 * dy3 - dx3 * dy1) / det;
    const a = x1 - x0 + g * x1, b = x3 - x0 + h * x3, c = x0;
    const d = y1 - y0 + g * y1, e = y3 - y0 + h * y3, f = y0;
    return `matrix3d(${a / S},${d / S},0,${g / S},${b / S},${e / S},0,${h / S},0,0,1,0,${c},${f},0,1)`;
  }

  // ---- Waveform seek bar ----
  // The shape of the real audio (peaks computed by the backend), mirrored like a
  // reflection; the played part glows with the theme colours.
  const wave = { id: null, peaks: null, loading: false, dragging: false, dragPos: 0, hoverX: null, lastKey: "", appear: 0 };

  async function loadWaveform(track) {
    if (!track || wave.id === track.id) return;
    wave.id = track.id;
    wave.peaks = null;
    wave.appear = 0;
    wave.loading = true;
    const res = await api.get_waveform(track.id);
    if (wave.id !== track.id) return;
    wave.loading = false;
    if (res && Array.isArray(res.peaks) && res.peaks.length) {
      wave.peaks = res.peaks;
      wave.appear = performance.now();
      wakeVisualizers();
    }
    wave.lastKey = "";
  }

  function wavePeakAt(frac) {
    const p = wave.peaks;
    if (!p) return 0.18 + 0.1 * Math.sin(frac * 40) * Math.sin(frac * 7.3);
    const x = frac * (p.length - 1);
    const i = Math.floor(x);
    const f = x - i;
    return (p[i] || 0) * (1 - f) + (p[Math.min(p.length - 1, i + 1)] || 0) * f;
  }

  function drawWave(now) {
    const box = $("np-wave");
    const canvas = $("np-wave-canvas");
    if (!box || !canvas || state.active_view !== "now-playing") return;
    const w = box.clientWidth;
    const h = box.clientHeight;
    if (!w || !h) return;
    const dur = Math.max(0.001, state.duration);
    const pos = wave.dragging ? wave.dragPos : Math.min(state.position, dur);
    const frac = Math.max(0, Math.min(1, pos / dur));
    const appearing = wave.peaks && now - wave.appear < 600;
    const key = `${w}x${h}|${Math.round(frac * w * 2)}|${wave.peaks ? wave.peaks.length : 0}|${wave.hoverX}|${state.playing}|${appearing ? now : 0}|${viz.colorsAt}`;
    if (key === wave.lastKey) return;
    wave.lastKey = key;

    const ctx = fitCanvas(canvas, w, h);
    ctx.clearRect(0, 0, w, h);
    const c = vizColors(now);
    const bw = w > 500 ? 3 : 2.4;
    const gap = w > 500 ? 2 : 1.6;
    const n = Math.max(20, Math.floor((w + gap) / (bw + gap)));
    const mid = h * 0.66;
    const grow = appearing ? Math.min(1, (now - wave.appear) / 600) : 1;
    const played = ctx.createLinearGradient(0, 0, w, 0);
    played.addColorStop(0, c.a1);
    played.addColorStop(0.55, c.a2);
    played.addColorStop(1, c.a3);
    const playedX = frac * w;
    for (let i = 0; i < n; i++) {
      const x = i * (bw + gap);
      const center = (x + bw / 2) / w;
      const amp = Math.max(0.06, Math.min(1, wavePeakAt(center))) * grow;
      const up = Math.max(1.5, amp * (mid - 2));
      const down = Math.max(1, amp * (h - mid - 2) * 0.9);
      const isPlayed = x + bw <= playedX;
      const partial = !isPlayed && x < playedX;
      ctx.globalAlpha = 1;
      ctx.fillStyle = isPlayed || partial ? played : "rgba(255,255,255,0.26)";
      if (wave.hoverX !== null && !isPlayed && x < wave.hoverX) ctx.fillStyle = "rgba(255,255,255,0.45)";
      roundBar(ctx, x, mid - up, bw, up, 1.2);
      ctx.globalAlpha = isPlayed ? 0.35 : 0.14;
      ctx.fillRect(x, mid + 1.5, bw, down);
    }
    ctx.globalAlpha = 1;
    // playhead
    ctx.save();
    ctx.shadowColor = c.a2;
    ctx.shadowBlur = 10;
    ctx.fillStyle = "#fff";
    ctx.fillRect(Math.max(0, playedX - 1), 2, 2, h - 4);
    ctx.restore();
  }

  function bindWaveform() {
    const box = $("np-wave");
    if (!box) return;
    const tip = $("np-wave-tip");
    const posFromEvent = (e) => {
      const r = box.getBoundingClientRect();
      const f = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
      return { f, x: f * r.width };
    };
    const showTip = (f, x) => {
      tip.textContent = fmtTime(f * state.duration);
      tip.style.left = `${x}px`;
      tip.classList.remove("hidden");
    };
    box.addEventListener("pointerover", wakeVisualizers);
    box.addEventListener("pointerdown", (e) => {
      wakeVisualizers();
      if (!state.duration) return;
      e.preventDefault();
      const { f, x } = posFromEvent(e);
      wave.dragging = true;
      state.seeking = true;
      wave.dragPos = f * state.duration;
      showTip(f, x);
      $("np-time-elapsed").textContent = fmtTime(wave.dragPos);
      try {
        box.setPointerCapture(e.pointerId);
      } catch (err) {
        /* ignore */
      }
    });
    box.addEventListener("pointermove", (e) => {
      const { f, x } = posFromEvent(e);
      if (wave.dragging) {
        wave.dragPos = f * state.duration;
        $("np-time-elapsed").textContent = fmtTime(wave.dragPos);
        showTip(f, x);
      } else if (e.pointerType === "mouse" && state.duration) {
        wave.hoverX = x;
        showTip(f, x);
      }
    });
    const end = async (e) => {
      if (!wave.dragging) return;
      wave.dragging = false;
      tip.classList.add("hidden");
      const target = wave.dragPos;
      state.position = target;
      await api.seek(target);
      state.seeking = false;
    };
    box.addEventListener("pointerup", end);
    box.addEventListener("pointercancel", end);
    box.addEventListener("pointerleave", () => {
      wave.hoverX = null;
      if (!wave.dragging) tip.classList.add("hidden");
    });
    box.addEventListener("keydown", (e) => {
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        e.stopPropagation();
        e.preventDefault();
        api.seek(Math.max(0, state.position + (e.key === "ArrowRight" ? 5 : -5)));
      }
    });
  }

  // ---- Tick Loop ----
  // Never stops: each part is guarded so one bad render can't freeze the player UI.
  function renderProgress() {
    if (!state.seeking) {
      const seekEl = $("np-seek");
      seekEl.max = Math.max(1, state.duration);
      seekEl.value = Math.min(state.position, seekEl.max);
      $("np-time-elapsed").textContent = fmtTime(state.position);
    }
    // at 0.90x a 3:00 song lasts 3:20: the countdown shows the real time left
    const rate = Math.abs(Number(state.config.speed || 1) - 1) > 0.01 ? Number(state.config.speed) : 1;
    $("np-time-remaining").textContent =
      state.ui.show_remaining === false
        ? fmtTime(state.duration / rate)
        : `-${fmtTime(Math.max(0, state.duration - state.position) / rate)}`;
    const pct = state.duration > 0 ? Math.min(100, (state.position / state.duration) * 100) : 0;
    $("mini-progress-fill").style.width = `${pct}%`;
    document.body.classList.toggle("is-playing", Boolean(state.playing));
    $("icon-play").classList.toggle("hidden", state.playing);
    $("icon-pause").classList.toggle("hidden", !state.playing);
    $("mini-icon-play").classList.toggle("hidden", state.playing);
    $("mini-icon-pause").classList.toggle("hidden", !state.playing);
  }

  function renderSleep(sleep) {
    const badge = $("sleep-badge");
    $("ctrl-sleep").classList.toggle("active", Boolean(sleep));
    if (!sleep) {
      badge.classList.add("hidden");
      return;
    }
    badge.textContent = sleep.end_of_track && !sleep.remaining ? "fin" : `${Math.ceil(sleep.remaining / 60)}m`;
    badge.classList.remove("hidden");
  }

  async function tickLoop() {
    try {
      if (api) {
        const tick = await api.get_playback_tick(state.queue_version);
        if (tick && tick.ok !== false) {
          state.playing = Boolean(tick.playing);
          state.position = Number(tick.position || 0);
          state.posAt = performance.now();
          if (lyr.on && !state.playing) updateLyrics(state.posAt, true);
          state.duration = Number(tick.duration || 0);
          state.spectrum = tick.spectrum || state.spectrum;

          if ("current_track" in tick) {
            const prevId = state.current_track ? state.current_track.id : null;
            state.queue_version = tick.queue_version;
            state.current_track = tick.current_track;
            state.queue_preview = tick.queue_preview || [];
            state.dynamic_palette = tick.dynamic_palette;
            try {
              applyTheme(state.config.theme, state.config.animated_bg, state.dynamic_palette);
              renderNowPlaying();
              if ((tick.current_track && tick.current_track.id) !== prevId) showNpError(null);
              updatePlayingHighlight();
            } catch (err) {
              console.error(err);
            }
          }

          try {
            renderProgress();
            renderSleep(tick.sleep);
            wakeVisualizers();
          } catch (err) {
            console.error(err);
          }

          if (tick.error) {
            showToast(tick.error, 5000);
            if (!tick.playing) showNpError(tick.error);
          }

          const pill = $("status-pill");
          if (tick.scan_status && tick.scan_status.scanning) {
            pill.textContent = `Escaneando: ${tick.scan_status.scanned}/${tick.scan_status.total || "?"}`;
            pill.classList.remove("hidden");
          } else if (tick.cover_job_status && tick.cover_job_status.running) {
            pill.textContent = `Carátulas: ${tick.cover_job_status.checked}/${tick.cover_job_status.total || "?"} (+${tick.cover_job_status.updated})`;
            pill.classList.remove("hidden");
          } else {
            pill.classList.add("hidden");
          }

          if (tick.scan_just_finished || tick.cover_just_finished) {
            await refreshLibrary();
            if (tick.cover_just_finished) {
              showToast(`Carátulas actualizadas: ${tick.cover_job_status.updated}`);
            }
          }
        }
      }
    } catch (err) {
      console.error(err);
    } finally {
      setTimeout(tickLoop, document.hidden ? 1000 : window.DISCO_MOBILE ? 250 : 120);
    }
  }

  // ---- Event Listeners ----
  function bindEvents() {
    // Window controls
    $("btn-minimize").addEventListener("click", () => api.minimize_window());
    $("btn-maximize").addEventListener("click", () => api.toggle_maximize());
    $("btn-close").addEventListener("click", () => api.close_app());
    $("btn-compact").addEventListener("click", async () => {
      const next = !state.config.compact_mode;
      const res = await api.set_compact_mode(next);
      state.config.compact_mode = res.compact_mode;
    });

    // Navigation
    document.querySelectorAll(".nav-item").forEach((btn) => {
      btn.addEventListener("click", () => switchView(btn.dataset.view));
    });
    document.querySelectorAll("[data-jump]").forEach((btn) => {
      btn.addEventListener("click", () => switchView(btn.dataset.jump));
    });
    $("mini-open-np").addEventListener("click", () => switchView("now-playing"));

    // Search (local and instant; see applySearch)
    let searchTimer = null;
    const runSearch = () => {
      const q = searchQuery();
      $("clear-search").classList.toggle("hidden", !$("global-search").value);
      applySearch();
      if (q && state.active_view !== "tracks" && state.active_view !== "albums") {
        switchView("tracks");
      }
      if (q && state.active_view === "albums" && !$("album-detail-panel").classList.contains("hidden")) {
        $("album-detail-panel").classList.add("hidden");
        $("albums-grid").classList.remove("hidden");
      }
      renderSearchResults();
    };
    const clearSearch = () => {
      $("global-search").value = "";
      $("clear-search").classList.add("hidden");
      applySearch();
      renderSearchResults();
    };
    $("global-search").addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(runSearch, state.allTracks.length > 4000 ? 120 : 40);
    });
    $("global-search").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        clearTimeout(searchTimer);
        runSearch();
        if (searchQuery() && state.active_view !== "tracks") switchView("tracks");
        if (window.DISCO_MOBILE) $("global-search").blur(); // hide the phone keyboard
      } else if (e.key === "Escape" && $("global-search").value) {
        e.preventDefault();
        e.stopPropagation();
        clearSearch();
      }
    });
    $("clear-search").addEventListener("click", () => {
      clearSearch();
      $("global-search").focus();
    });

    // Transport
    $("ctrl-play").addEventListener("click", togglePlay);
    $("mini-play").addEventListener("click", togglePlay);
    $("ctrl-next").addEventListener("click", async () => handlePlayResult(await api.next_track(false)));
    $("mini-next").addEventListener("click", async () => handlePlayResult(await api.next_track(false)));
    $("ctrl-prev").addEventListener("click", async () => handlePlayResult(await api.prev_track()));
    $("mini-prev").addEventListener("click", async () => handlePlayResult(await api.prev_track()));

    $("ctrl-shuffle").addEventListener("click", toggleShuffle);
    $("ctrl-repeat").addEventListener("click", async () => {
      const res = await api.cycle_repeat();
      state.config.repeat = res.repeat;
      renderTransportControls();
    });
    $("ctrl-fav").addEventListener("click", () => {
      if (state.current_track) toggleFavorite(state.current_track.id);
    });

    // Seek & Volume
    // Seek: the old version could stay "grabbed" forever if the mouse was released outside the bar.
    const seekEl = $("np-seek");
    seekEl.addEventListener("pointerdown", () => (state.seeking = true));
    seekEl.addEventListener("input", () => {
      state.seeking = true;
      $("np-time-elapsed").textContent = fmtTime(Number(seekEl.value));
    });
    seekEl.addEventListener("change", async () => {
      const target = Number(seekEl.value);
      state.position = target;
      await api.seek(target);
      state.seeking = false;
    });
    const releaseSeek = () => {
      if (state.seeking) setTimeout(() => (state.seeking = false), 350);
    };
    window.addEventListener("pointerup", releaseSeek);
    window.addEventListener("blur", releaseSeek);
    const sendVolume = throttle(async () => {
      const res = await api.set_volume(Number($("ctrl-volume").value), false);
      if (res && res.ok !== false && typeof res.volume === "number") {
        state.config.volume = res.volume;
        state.config.muted = res.muted;
      }
    }, 50);
    $("ctrl-volume").addEventListener("input", () => {
      const v = Number($("ctrl-volume").value);
      state.config.volume = v;
      state.config.muted = false;
      $("vol-label").textContent = `${Math.round(v * 100)}%`;
      sendVolume();
    });
    $("btn-mute").addEventListener("click", toggleMute);

    // Now Playing Cover button
    $("np-fetch-cover-btn").addEventListener("click", () => {
      if (!state.current_track) return;
      openCoverModal({ track_id: state.current_track.id });
    });

    // Tracks actions
    $("btn-play-all-tracks").addEventListener("click", () => {
      const list = sortedTracks();
      if (list.length) playTrack(list[0].id, list.map((t) => t.id));
    });
    $("btn-shuffle-all-tracks").addEventListener("click", async () => {
      if (!state.tracks.length) return;
      const res = await api.set_shuffle(true);
      state.config.shuffle = res.shuffle !== false;
      renderTransportControls();
      const idx = Math.floor(Math.random() * state.tracks.length);
      playTrack(state.tracks[idx].id, state.tracks.map((t) => t.id));
    });
    document.querySelectorAll("#tracks-sort [data-sort]").forEach((b) => {
      b.addEventListener("click", () => savePrefs({ sort: b.dataset.sort }, renderMainTracks));
    });
    $("tracks-sort-dir").addEventListener("click", () =>
      savePrefs({ sort_dir: state.ui.sort_dir === -1 ? 1 : -1 }, renderMainTracks)
    );

    // Albums actions
    $("btn-auto-covers").addEventListener("click", async () => {
      const res = await api.auto_fetch_missing_covers();
      if (res.ok) showToast("Buscando carátulas faltantes en segundo plano...");
      else showToast(res.error || "Búsqueda en progreso");
    });
    $("btn-close-album").addEventListener("click", () => {
      $("album-detail-panel").classList.add("hidden");
      $("albums-grid").classList.remove("hidden");
    });
    $("ad-play").addEventListener("click", async () => {
      if (state.active_album) handlePlayResult(await api.play_album(state.active_album.album_id, 0));
    });
    $("ad-pin").addEventListener("click", async () => {
      if (!state.active_album) return;
      const res = await api.toggle_pin("album", state.active_album.album_id);
      const snap = await api.get_library_snapshot("");
      applyLibrarySnapshot(snap);
      showToast(res.pinned ? "Álbum fijado en Pins" : "Álbum quitado de Pins");
    });
    // Folders actions
    $("btn-add-folder").addEventListener("click", async () => {
      const res = await api.add_music_folder();
      if (res.ok) {
        const snap = await api.get_library_snapshot("");
        applyLibrarySnapshot(snap);
        showToast("Carpeta agregada y escaneando música...");
      }
    });
    $("btn-rescan").addEventListener("click", async () => {
      await api.rescan_library();
      showToast("Escaneando biblioteca...");
    });
    $("btn-play-folder").addEventListener("click", () => {
      if (!state.active_folder) return;
      const matches = state.allTracks.filter((t) => t.folder === state.active_folder);
      if (matches.length) playTrack(matches[0].id, matches.map((m) => m.id));
    });

    // Equalizer
    $("eq-enabled-toggle").addEventListener("change", () => {
      state.config.eq_enabled = $("eq-enabled-toggle").checked;
      pushEqToBackend();
    });
    $("eq-preamp-slider").addEventListener("input", () => {
      const val = Number($("eq-preamp-slider").value);
      state.config.eq_preamp = val;
      $("eq-preamp-val").textContent = `${val > 0 ? "+" : ""}${val.toFixed(1)} dB`;
      pushEqToBackend();
    });
    $("btn-eq-reset").addEventListener("click", async () => {
      const res = await api.apply_eq_preset("flat");
      state.config.eq_enabled = true;
      state.config.eq_preamp = res.preamp;
      state.config.eq_bands = res.bands;
      state.config.eq_preset = "flat";
      renderEqualizer();
      updateSidebarBadges();
    });
    $("btn-eq-save").addEventListener("click", async () => {
      const name = window.prompt("Nombre para tu preset de ecualizador:");
      if (!name) return;
      const res = await api.save_custom_eq_preset(name, state.config.eq_preamp, state.config.eq_bands);
      if (res.ok) {
        state.config.custom_eq_presets = res.custom_eq_presets;
        state.config.eq_preset = res.preset_id;
        renderEqualizer();
        showToast(`Preset "${name}" guardado`);
      }
    });

    // Room & Speed/Pitch
    const pushRoomThrottled = throttle(pushRoomSliders, 90);
    ["fx-room-size", "fx-wet-level", "fx-damping", "fx-delay-mix"].forEach((id) => {
      $(id).addEventListener("input", () => {
        $("fx-room-val").textContent = `${Math.round(Number($("fx-room-size").value) * 100)}%`;
        $("fx-wet-val").textContent = `${Math.round(Number($("fx-wet-level").value) * 100)}%`;
        $("fx-damp-val").textContent = `${Math.round(Number($("fx-damping").value) * 100)}%`;
        $("fx-delay-val").textContent = `${Math.round(Number($("fx-delay-mix").value) * 100)}%`;
        pushRoomThrottled();
      });
    });
    $("sp-speed-slider").addEventListener("input", pushSpeedPitch);
    $("sp-pitch-slider").addEventListener("input", pushSpeedPitch);
    $("sp-link-toggle").addEventListener("change", pushSpeedPitch);
    document.querySelectorAll("#speed-pills .chip-btn").forEach((b) => {
      b.addEventListener("click", () => {
        $("sp-speed-slider").value = b.dataset.speed;
        pushSpeedPitch();
      });
    });
    document.querySelectorAll("#pitch-pills .chip-btn").forEach((b) => {
      b.addEventListener("click", () => {
        if ($("sp-link-toggle").checked) {
          $("sp-link-toggle").checked = false;
        }
        $("sp-pitch-slider").value = b.dataset.pitch;
        pushSpeedPitch();
      });
    });
    $("btn-perfect-slow").addEventListener("click", togglePerfectSlow);
    $("np-perfect-slow").addEventListener("click", togglePerfectSlow);
    $("btn-sp-reset").addEventListener("click", () => {
      $("sp-speed-slider").value = 1.0;
      $("sp-pitch-slider").value = 0.0;
      $("sp-link-toggle").checked = false;
      pushSpeedPitch();
    });

    // Theme anim toggle
    $("theme-anim-toggle").addEventListener("change", async () => {
      const anim = $("theme-anim-toggle").checked;
      const res = await api.set_theme(state.config.theme || "disco_classic", anim);
      state.config.animated_bg = res.animated_bg;
      applyTheme(state.config.theme, state.config.animated_bg, state.dynamic_palette);
    });

    // Cover Modal close & local
    $("cover-modal-close").addEventListener("click", () => $("cover-modal").classList.add("hidden"));
    $("cover-modal").addEventListener("click", (e) => {
      if (e.target === $("cover-modal")) $("cover-modal").classList.add("hidden");
    });
    $("cover-modal-local").addEventListener("click", async () => {
      const res = await api.pick_local_cover(state.cover_target.track_id, null, false);
      await afterCoverChange(res, "Carátula guardada para esta canción");
    });
    $("cover-modal-auto").addEventListener("click", () => runCoverSearch(null));
    $("cover-form").addEventListener("submit", (e) => {
      e.preventDefault();
      runCoverSearch({ title: $("cov-q-title").value.trim(), artist: $("cov-q-artist").value.trim(), album: $("cov-q-album").value.trim() });
    });
    $("cover-modal-reset").addEventListener("click", async () => {
      const res = await api.reset_track_cover(state.cover_target.track_id);
      await afterCoverChange(res, "Se restauró la carátula original");
    });

    // Lyrics
    $("np-lyrics-btn").addEventListener("click", () => setLyricsMode(!lyr.on));
    $("lyrics-close").addEventListener("click", () => setLyricsMode(false));
    $("lyrics-search-btn").addEventListener("click", openLyricsSearch);
    $("lyrics-manual-btn").addEventListener("click", openLyricsSearch);
    $("lyrics-modal-close").addEventListener("click", () => $("lyrics-modal").classList.add("hidden"));
    $("lyrics-modal").addEventListener("click", (e) => {
      if (e.target === $("lyrics-modal")) $("lyrics-modal").classList.add("hidden");
    });
    $("lyrics-form").addEventListener("submit", (e) => {
      e.preventDefault();
      runLyricsSearch();
    });

    // Keyboard shortcuts
    window.addEventListener("keydown", async (e) => {
      const t = e.target || {};
      const tag = t.tagName || "";
      const typing = tag === "TEXTAREA" || tag === "SELECT" || (tag === "INPUT" && !["range", "checkbox"].includes(t.type));
      const k = e.key.toLowerCase();
      if (e.key === "Escape") {
        closePopovers();
        document.querySelectorAll(".modal-backdrop:not(.hidden)").forEach((m) => m.classList.add("hidden"));
        return;
      }
      if (e.ctrlKey && k === "f") {
        e.preventDefault();
        $("global-search").focus();
        return;
      }
      if (e.ctrlKey && k === "o") {
        e.preventDefault();
        openFiles();
        return;
      }
      if (typing || e.ctrlKey || e.altKey || e.metaKey) return;
      const onRange = tag === "INPUT" && t.type === "range";
      if (e.code === "Space") {
        e.preventDefault();
        togglePlay();
      } else if (e.code === "ArrowRight" && !onRange) {
        api.seek(state.position + (e.shiftKey ? 30 : 5));
      } else if (e.code === "ArrowLeft" && !onRange) {
        api.seek(Math.max(0, state.position - (e.shiftKey ? 30 : 5)));
      } else if ((e.code === "ArrowUp" || e.code === "ArrowDown") && !onRange) {
        e.preventDefault();
        const v = Math.max(0, Math.min(1, (state.config.volume ?? 0.85) + (e.code === "ArrowUp" ? 0.05 : -0.05)));
        const res = await api.set_volume(v, false);
        if (res.ok !== false) {
          state.config.volume = res.volume;
          state.config.muted = res.muted;
          renderTransportControls();
          showToast(`Volumen ${Math.round(v * 100)}%`, 900);
        }
      } else if (k === "n") {
        handlePlayResult(await api.next_track(false));
      } else if (k === "p") {
        handlePlayResult(await api.prev_track());
      } else if (k === "m") {
        toggleMute();
      } else if (k === "q") {
        switchView(state.active_view === "queue" ? "now-playing" : "queue");
      } else if (k === "l" && state.current_track) {
        toggleFavorite(state.current_track.id);
      }
    });

    // Open files, error banner, sleep timer, queue view
    $("btn-open-files").addEventListener("click", openFiles);
    $("np-error-close").addEventListener("click", () => showNpError(null));
    $("np-error-skip").addEventListener("click", async () => {
      showNpError(null);
      handlePlayResult(await api.next_track(false));
    });
    $("ctrl-sleep").addEventListener("click", (e) => {
      e.stopPropagation();
      const menu = $("sleep-menu");
      const open = menu.classList.contains("hidden");
      closePopovers();
      menu.classList.toggle("hidden", !open);
    });
    $("sleep-menu").querySelectorAll("[data-sleep]").forEach((b) => {
      b.addEventListener("click", async () => {
        const v = b.dataset.sleep;
        const res = v === "track" ? await api.set_sleep_timer(0, true) : await api.set_sleep_timer(Number(v), false);
        closePopovers();
        if (res.ok === false) return showToast(res.error || "No se pudo programar");
        renderSleep(v === "0" ? null : res);
        showToast(v === "0" ? "Temporizador desactivado" : v === "track" ? "Se detendrá al terminar esta pista" : `Se pausará en ${v} minutos`);
      });
    });
    $("btn-queue-jump").addEventListener("click", scrollQueueToCurrent);
    $("btn-queue-shuffle").addEventListener("click", async () => {
      await toggleShuffle(true);
      loadQueue(true);
    });
    $("btn-queue-clear").addEventListener("click", async () => {
      const res = await api.queue_clear();
      if (res.ok) {
        applyQueueResult(res);
        showToast("Cola limpia (se conserva la pista actual)");
      }
    });
    bindQueueList();
    bindContextMenu();
    document.addEventListener("click", (e) => {
      if (!e.target.closest(".popover")) closePopovers();
    });
  }

  // ---- Acerca de ----
  // Pon aquí tu link de donaciones (Ko-fi, PayPal...). Vacío = "muy pronto".
  const DONATE_URL = "";
  let aboutLoaded = false;
  async function renderAbout() {
    const btn = $("about-donate-btn");
    if (btn) {
      btn.classList.toggle("hidden", !DONATE_URL);
      if (DONATE_URL) btn.href = DONATE_URL;
      $("about-donate-soon").classList.toggle("hidden", Boolean(DONATE_URL));
    }
    if (aboutLoaded) return;
    const info = await api.get_app_info();
    if (info && info.version) {
      $("about-version").textContent = `versión ${info.version}`;
      aboutLoaded = true;
    }
  }

  // ---- Shared actions ----
  async function togglePlay() {
    const res = await api.toggle_play_pause();
    if (res.current_track || res.ok === false) handlePlayResult(res);
    else if (typeof res.playing === "boolean") {
      state.playing = res.playing;
      renderProgress();
    }
  }

  async function toggleMute() {
    const res = await api.set_volume(state.config.volume ?? 0.85, !state.config.muted);
    if (res.ok === false) return;
    state.config.muted = res.muted;
    renderTransportControls();
  }

  async function toggleShuffle(forceOn) {
    const want = forceOn === true ? true : !state.config.shuffle;
    const res = await api.set_shuffle(want, forceOn === true);
    if (res.ok === false) return;
    state.config.shuffle = res.shuffle;
    state.queue_version = -1;
    renderTransportControls();
    if (state.active_view === "queue") loadQueue(false);
  }

  async function toggleFavorite(trackId) {
    const res = await api.toggle_favorite(trackId);
    if (res.ok === false) return;
    const t = state.allTracks.find((x) => x.id === trackId);
    if (t) t.is_favorite = res.is_favorite;
    if (state.current_track && state.current_track.id === trackId) {
      state.current_track.is_favorite = res.is_favorite;
      renderNowPlaying();
    }
    document.querySelectorAll(`.track-row[data-track-id="${CSS.escape(trackId)}"]`).forEach((r) =>
      r.classList.toggle("is-fav", Boolean(res.is_favorite))
    );
    renderPinsAndHistory();
    showToast(res.is_favorite ? "Agregada a Me gusta" : "Quitada de Me gusta", 1500);
  }

  async function openFiles() {
    const res = await api.open_files();
    if (res && res.cancelled) return;
    handlePlayResult(res);
  }

  function closePopovers() {
    document.querySelectorAll(".popover").forEach((p) => p.classList.add("hidden"));
  }

  // ---- Context menu for any track (right click) ----
  let ctxTarget = null;
  function bindContextMenu() {
    const menu = $("ctx-menu");
    document.addEventListener("contextmenu", (e) => {
      const el = e.target.closest("[data-track-id]");
      if (!el) return;
      e.preventDefault();
      const id = el.dataset.trackId;
      const t = state.allTracks.find((x) => x.id === id) || (state.current_track && state.current_track.id === id ? state.current_track : null);
      const qindex = el.dataset.qindex !== undefined ? Number(el.dataset.qindex) : null;
      ctxTarget = { id, qindex, el };
      $("ctx-title").textContent = t ? `${t.title} — ${t.artist}` : "pista";
      menu.querySelector('[data-act="fav"]').textContent = t && t.is_favorite ? "Quitar de Me gusta" : "Me gusta";
      menu.querySelector('[data-act="qremove"]').classList.toggle("hidden", qindex === null || qindex === state.queue_current);
      closePopovers();
      menu.classList.remove("hidden");
      const w = menu.offsetWidth;
      const h = menu.offsetHeight;
      menu.style.left = `${Math.min(e.clientX, window.innerWidth - w - 8)}px`;
      menu.style.top = `${Math.min(e.clientY, window.innerHeight - h - 8)}px`;
    });
    menu.querySelectorAll("[data-act]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const target = ctxTarget;
        closePopovers();
        if (!target) return;
        const { id, qindex, el } = target;
        switch (btn.dataset.act) {
          case "play":
            if (qindex !== null) handlePlayResult(await api.queue_play_index(qindex));
            else el.click();
            break;
          case "next": {
            const res = await api.queue_add([id], true);
            if (res.ok) {
              state.queue_version = -1;
              showToast("Sonará a continuación", 1500);
              if (state.active_view === "queue") loadQueue(false);
            }
            break;
          }
          case "queue": {
            const res = await api.queue_add([id], false);
            if (res.ok) {
              state.queue_version = -1;
              showToast("Agregada al final de la cola", 1500);
              if (state.active_view === "queue") loadQueue(false);
            }
            break;
          }
          case "fav":
            toggleFavorite(id);
            break;
          case "pin": {
            const res = await api.toggle_pin("track", id);
            await refreshLibrary();
            showToast(res.pinned ? "Fijada en Pins" : "Quitada de Pins", 1500);
            break;
          }
          case "cover":
            openCoverModal({ track_id: id });
            break;
          case "reveal": {
            const res = await api.reveal_in_folder(id);
            if (res.ok === false) showToast(res.error || "No se pudo abrir la carpeta");
            break;
          }
          case "qremove": {
            const res = await api.queue_remove(qindex);
            if (res.ok) applyQueueResult(res);
            else if (res.error) showToast(res.error);
            break;
          }
        }
      });
    });
  }

  // ---- Personalization ----
  let prefsTimer = null;
  let pendingPrefs = {};
  function savePrefs(patch, after) {
    state.ui = { ...state.ui, ...patch };
    pendingPrefs = { ...pendingPrefs, ...patch };
    applyUiPrefs();
    if (after) after();
    clearTimeout(prefsTimer);
    prefsTimer = setTimeout(() => {
      const toSend = pendingPrefs;
      pendingPrefs = {};
      api.set_ui_prefs(toSend);
    }, 250);
  }

  function applyUiPrefs() {
    const ui = state.ui;
    const body = document.body;
    body.classList.toggle("density-compact", ui.density === "compact");
    body.classList.toggle("np-right", ui.np_layout === "right");
    body.classList.toggle("np-stacked", ui.np_layout === "stacked");
    body.classList.toggle("hide-spectrum", ui.show_spectrum === false);
    body.classList.toggle("cover-cd", ui.cover_style !== "square");
    requestAnimationFrame(fitCdArt);
    body.classList.toggle("hide-upnext", ui.show_upnext === false);
    ["thumb", "album", "duration", "actions"].forEach((c) => body.classList.toggle(`hide-col-${c}`, ui[`col_${c}`] === false));
    const cols = [];
    if (ui.col_thumb !== false) cols.push("42px");
    cols.push("1.6fr", "1.1fr");
    if (ui.col_album !== false) cols.push("1.1fr");
    if (ui.col_duration !== false) cols.push("64px");
    if (ui.col_actions !== false) cols.push("96px");
    const root = document.documentElement.style;
    root.setProperty("--track-cols", cols.join(" "));
    root.setProperty("--np-cover-size", `${Number(ui.cover_size) || 370}px`);
    body.style.zoom = String(Number(ui.scale) || 1);

    // Sidebar order & visibility
    const nav = $("disco-nav");
    const order = (ui.nav_order || []).filter((v) => NAV_VIEWS.some((n) => n[0] === v));
    NAV_VIEWS.forEach(([v]) => {
      if (!order.includes(v)) order.push(v);
    });
    const hidden = new Set(ui.nav_hidden || []);
    order.forEach((v) => {
      const btn = nav.querySelector(`[data-view="${v}"]`);
      if (!btn) return;
      nav.appendChild(btn);
      btn.classList.toggle("hidden", hidden.has(v) && !LOCKED_NAV.has(v));
    });
  }

  function renderPersonalize() {
    const ui = state.ui;
    const pal = ui.custom_palette || {};
    $("pref-color-1").value = pal.primary || "#ff6a00";
    $("pref-color-2").value = pal.secondary || "#ec008c";
    $("pref-color-3").value = pal.tertiary || "#8e2de2";
    $("pref-scale").value = ui.scale || 1;
    $("pref-scale-val").textContent = `${Math.round((ui.scale || 1) * 100)}%`;
    $("pref-cover-size").value = ui.cover_size || 370;
    $("pref-cover-val").textContent = `${ui.cover_size || 370} px`;
    $("pref-resume").checked = state.config.resume_playback !== false;
    document.querySelectorAll("#pref-density [data-val]").forEach((b) => b.classList.toggle("active", b.dataset.val === (ui.density || "comfortable")));
    document.querySelectorAll("#pref-np-layout [data-val]").forEach((b) => b.classList.toggle("active", b.dataset.val === (ui.np_layout || "left")));
    document.querySelectorAll("#pref-cover-style [data-val]").forEach((b) => b.classList.toggle("active", b.dataset.val === (ui.cover_style || "cd")));
    document.querySelectorAll("[data-pref]").forEach((cb) => {
      cb.checked = ui[cb.dataset.pref] !== false;
    });

    const order = (ui.nav_order || DEFAULT_PREFS.nav_order).slice();
    NAV_VIEWS.forEach(([v]) => {
      if (!order.includes(v)) order.push(v);
    });
    const hidden = new Set(ui.nav_hidden || []);
    const names = Object.fromEntries(NAV_VIEWS);
    $("pref-nav-list").innerHTML = order
      .filter((v) => names[v])
      .map(
        (v) => `
        <div class="pref-nav-item ${hidden.has(v) ? "off" : ""}" data-view="${v}">
          <span class="drag-handle">⋮⋮</span>
          <span class="name">${escapeHtml(names[v])}</span>
          ${
            LOCKED_NAV.has(v)
              ? ""
              : `<label class="disco-switch"><input type="checkbox" ${hidden.has(v) ? "" : "checked"} /><span class="switch-slider"></span></label>`
          }
        </div>`
      )
      .join("");
    $("pref-start-view").innerHTML = order
      .filter((v) => names[v] && !hidden.has(v))
      .map((v) => `<option value="${v}" ${v === (ui.start_view || "now-playing") ? "selected" : ""}>${escapeHtml(names[v])}</option>`)
      .join("");
  }

  function bindPersonalize() {
    $("btn-apply-custom-color").addEventListener("click", async () => {
      const p1 = $("pref-color-1").value;
      const p2 = $("pref-color-2").value;
      const p3 = $("pref-color-3").value;
      const hex = p2.replace("#", "");
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const palette = { name: "Mi color", primary: p1, secondary: p2, tertiary: p3, glow: `rgba(${r}, ${g}, ${b}, 0.36)` };
      savePrefs({ custom_palette: palette });
      const res = await api.set_theme("custom", null);
      state.config.theme = res.theme || "custom";
      applyTheme("custom", state.config.animated_bg, state.dynamic_palette);
      renderThemes();
      showToast("Tu color se aplicó");
    });
    $("pref-scale").addEventListener("input", () => {
      $("pref-scale-val").textContent = `${Math.round(Number($("pref-scale").value) * 100)}%`;
    });
    $("pref-scale").addEventListener("change", () => savePrefs({ scale: Number($("pref-scale").value) }));
    $("pref-cover-size").addEventListener("input", () => {
      $("pref-cover-val").textContent = `${$("pref-cover-size").value} px`;
      savePrefs({ cover_size: Number($("pref-cover-size").value) });
    });
    document.querySelectorAll("#pref-density [data-val]").forEach((b) =>
      b.addEventListener("click", () => savePrefs({ density: b.dataset.val }, renderPersonalize))
    );
    document.querySelectorAll("#pref-np-layout [data-val]").forEach((b) =>
      b.addEventListener("click", () => savePrefs({ np_layout: b.dataset.val }, renderPersonalize))
    );
    document.querySelectorAll("#pref-cover-style [data-val]").forEach((b) =>
      b.addEventListener("click", () => savePrefs({ cover_style: b.dataset.val }, renderPersonalize))
    );
    document.querySelectorAll("[data-pref]").forEach((cb) =>
      cb.addEventListener("change", () => savePrefs({ [cb.dataset.pref]: cb.checked }, renderProgress))
    );
    $("pref-resume").addEventListener("change", async () => {
      const res = await api.set_option("resume_playback", $("pref-resume").checked);
      if (res.ok) state.config.resume_playback = $("pref-resume").checked;
    });
    $("pref-start-view").addEventListener("change", () => savePrefs({ start_view: $("pref-start-view").value }));
    $("btn-prefs-reset").addEventListener("click", () => {
      const keepPalette = state.ui.custom_palette;
      state.ui = { ...DEFAULT_PREFS, custom_palette: keepPalette };
      savePrefs({ ...state.ui }, renderPersonalize);
      renderMainTracks();
      showToast("Diseño restablecido");
    });

    // Sidebar list: toggle + drag reorder
    const list = $("pref-nav-list");
    list.addEventListener("change", (e) => {
      const item = e.target.closest(".pref-nav-item");
      if (!item) return;
      const hidden = new Set(state.ui.nav_hidden || []);
      if (e.target.checked) hidden.delete(item.dataset.view);
      else hidden.add(item.dataset.view);
      savePrefs({ nav_hidden: [...hidden] }, renderPersonalize);
    });
    makeSortable(list, ".pref-nav-item", ".drag-handle", (from, to) => {
      const order = [...list.querySelectorAll(".pref-nav-item")].map((x) => x.dataset.view);
      const [moved] = order.splice(from, 1);
      order.splice(to, 0, moved);
      savePrefs({ nav_order: order }, renderPersonalize);
    });
  }

  // ---- YouTube Music (playlists emparejadas con la biblioteca local) ----
  const yt = { loaded: false, playlists: [], current: null };

  function ytShow(section) {
    const ids = { missing: "yt-missing", connect: "yt-connect", playlists: "yt-playlists-wrap", detail: "yt-detail" };
    Object.values(ids).forEach((id) => $(id).classList.add("hidden"));
    if (ids[section]) $(ids[section]).classList.remove("hidden");
    const connected = section === "playlists" || section === "detail";
    $("btn-yt-refresh").classList.toggle("hidden", !connected);
    $("btn-yt-disconnect").classList.toggle("hidden", !connected);
  }

  function ytSetLoading(msg) {
    const el = $("yt-loading");
    el.textContent = msg || "";
    el.classList.toggle("hidden", !msg);
  }

  async function onYtViewOpened() {
    if (yt.loaded || !api) return;
    const st = await api.yt_status();
    if (!st.available) {
      ytShow("missing");
    } else if (!st.has_saved_auth) {
      ytShow("connect");
    } else {
      await loadYtPlaylists();
    }
  }

  async function loadYtPlaylists() {
    ytShow(null);
    ytSetLoading("Cargando tus playlists...");
    const res = await api.yt_list_playlists();
    ytSetLoading("");
    if (!res.ok) {
      // Sesión guardada pero falló: deja Actualizar y Desconectar a la mano
      $("yt-playlists").innerHTML = `<div class="yt-error">${escapeHtml(res.error || "No se pudieron cargar las playlists.")}</div>`;
      ytShow("playlists");
      return;
    }
    yt.playlists = res.playlists || [];
    yt.loaded = true;
    renderYtPlaylists();
    ytShow("playlists");
  }

  function renderYtPlaylists() {
    $("yt-playlists").innerHTML = yt.playlists
      .map((p) => {
        const meta = p.count != null ? `${p.count} canciones` : "Abrir";
        return `
          <div class="folder-tile" data-yt-id="${escapeHtml(p.id)}">
            <div class="folder-tile-icon">${p.id === "LM" ? "♥" : "♪"}</div>
            <div class="yt-tile-text">
              <div class="folder-path">${escapeHtml(p.title)}</div>
              <div class="folder-meta">${meta}</div>
            </div>
          </div>`;
      })
      .join("");
    $("yt-playlists").querySelectorAll(".folder-tile").forEach((tile) => {
      tile.addEventListener("click", () => openYtPlaylist(tile.dataset.ytId));
    });
  }

  async function openYtPlaylist(playlistId) {
    ytShow(null);
    ytSetLoading("Leyendo la playlist y buscándola en tu biblioteca...");
    const res = await api.yt_match_playlist(playlistId);
    ytSetLoading("");
    if (!res.ok) {
      showToast(res.error || "No se pudo leer la playlist.", 4500);
      ytShow("playlists");
      return;
    }
    yt.current = res;
    renderYtDetail();
    ytShow("detail");
  }

  function renderYtDetail() {
    const r = yt.current;
    if (!r) return;
    const missing = r.total - r.matched;
    $("yt-detail-title").textContent = r.title;
    $("yt-detail-summary").textContent =
      r.total === 0
        ? "Esta playlist está vacía."
        : `${r.matched} de ${r.total} están en tu biblioteca${missing ? `, faltan ${missing}` : ""}`;
    $("btn-yt-play").disabled = !r.matched_ids.length;

    $("yt-tracks").innerHTML = r.items
      .map((it) => {
        const loc = it.local;
        const dur = it.yt.duration ? fmtTime(it.yt.duration) : "";
        return `
          <div class="yt-row ${loc ? "local" : "missing"}" ${loc ? `data-track-id="${escapeHtml(loc.id)}"` : ""}>
            <div class="yt-status">${loc ? "en biblioteca" : "falta"}</div>
            <div class="track-title-cell">${escapeHtml(it.yt.title)}</div>
            <div class="track-sub-cell">${escapeHtml(it.yt.artist)}</div>
            <div class="track-sub-cell yt-album-cell">${escapeHtml(it.yt.album)}</div>
            <div class="track-dur-cell">${dur}</div>
          </div>`;
      })
      .join("");

    $("yt-tracks").querySelectorAll(".yt-row.local").forEach((row) => {
      row.addEventListener("click", () => playTrack(row.dataset.trackId, yt.current.matched_ids));
    });
    refreshYtPlayingHighlight();
  }

  function refreshYtPlayingHighlight() {
    const curId = state.current_track ? state.current_track.id : null;
    document.querySelectorAll("#yt-tracks .yt-row.local").forEach((row) => {
      row.classList.toggle("playing", row.dataset.trackId === curId);
    });
  }

  function bindYouTubeMusic() {
    $("btn-yt-connect").addEventListener("click", async () => {
      const btn = $("btn-yt-connect");
      const errEl = $("yt-connect-error");
      errEl.textContent = "";
      btn.disabled = true;
      btn.textContent = "Conectando...";
      try {
        const res = await api.yt_connect($("yt-headers-input").value);
        if (!res.ok) {
          errEl.textContent = res.error || "No se pudo conectar.";
          return;
        }
        $("yt-headers-input").value = "";
        showToast("Cuenta de YouTube Music conectada");
        await loadYtPlaylists();
      } finally {
        btn.disabled = false;
        btn.textContent = "Conectar";
      }
    });

    $("btn-yt-disconnect").addEventListener("click", async () => {
      await api.yt_disconnect();
      yt.loaded = false;
      yt.playlists = [];
      yt.current = null;
      ytShow("connect");
      showToast("Cuenta desconectada");
    });

    $("btn-yt-refresh").addEventListener("click", () => {
      yt.loaded = false;
      loadYtPlaylists();
    });

    $("btn-yt-back").addEventListener("click", () => ytShow("playlists"));

    $("btn-yt-play").addEventListener("click", () => {
      const ids = yt.current ? yt.current.matched_ids : [];
      if (ids.length) playTrack(ids[0], ids);
    });
  }

  let started = false;
  async function initApp() {
    // pywebview can fire "ready" after the API already exists: without this guard every
    // button got two listeners (play/pause toggled twice = "nothing happens").
    if (started || !window.pywebview || !window.pywebview.api) return;
    started = true;
    api = makeSafeApi(window.pywebview.api);

    const initial = await api.get_initial_state();
    state.config = initial.config || {};
    state.presets = initial.presets || state.presets;
    setLibrary(initial.tracks, initial.albums);
    state.folders = initial.folders || [];
    state.folder_tree = initial.folder_tree || [];
    state.history = initial.history || [];
    state.pins = initial.pins || [];
    state.current_track = initial.current_track;
    state.queue_preview = initial.queue_preview || [];
    state.dynamic_palette = initial.dynamic_palette;
    state.queue_version = initial.queue_version ?? -1;
    state.ui = { ...DEFAULT_PREFS, ...(state.config.ui_prefs || {}) };
    if (LEGACY_VIEWS[state.ui.start_view]) state.ui.start_view = LEGACY_VIEWS[state.ui.start_view];
    state.ui.nav_order = (state.ui.nav_order || []).map((v) => LEGACY_VIEWS[v] || v).filter((v, i, a) => a.indexOf(v) === i);
    state.ui.nav_hidden = (state.ui.nav_hidden || []).filter((v) => !LEGACY_VIEWS[v]);
    if (initial.resume_position) state.position = initial.resume_position;
    if (state.current_track) state.duration = Number(state.current_track.duration || 0);

    if (window.DISCO_MOBILE) {
      document.body.classList.add("tools-side");
      $("np-cover-box").appendChild(document.querySelector(".np-cover-tools"));
    }
    bindEvents();
    bindYouTubeMusic();
    bindPersonalize();
    bindWaveform();
    applyUiPrefs();
    renderPerfectSlow();
    applyTheme(state.config.theme || "disco_classic", state.config.animated_bg ?? true, state.dynamic_palette);
    renderThemes();
    renderEqualizer();
    renderEffectsAndSpeed();
    renderTransportControls();
    renderMainTracks();
    renderAlbumsGrid();
    renderPinsAndHistory();
    renderFoldersView();
    renderNowPlaying();
    renderProgress();
    if (state.ui.lyrics_on) setLyricsMode(true, false);
    const hiddenViews = new Set(state.ui.nav_hidden || []);
    const start = state.ui.start_view && !hiddenViews.has(state.ui.start_view) ? state.ui.start_view : "now-playing";
    if (start !== "now-playing") switchView(start);

    // Auto-scan in background on startup to pick up any new files
    api.rescan_library();
    wakeVisualizers();
    window.addEventListener("resize", () => {
      wave.lastKey = "";
      npSpecWasEmpty = false;
      wakeVisualizers();
    });
    if (window.ResizeObserver && $("cd-stage")) new ResizeObserver(fitCdArt).observe($("cd-stage"));
    fitCdArt();
    tickLoop();
  }

  window.addEventListener("pywebviewready", initApp);
  if (window.pywebview && window.pywebview.api) {
    initApp();
  }
})();
