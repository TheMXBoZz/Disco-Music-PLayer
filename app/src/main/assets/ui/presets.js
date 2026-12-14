// Generated from backend/presets.py + backend/config.py: same presets as the desktop app.
window.DISCO_PRESETS = {
 "eq_frequencies": [
  32,
  64,
  125,
  250,
  500,
  1000,
  2000,
  4000,
  8000,
  16000
 ],
 "eq_labels": [
  "32",
  "64",
  "125",
  "250",
  "500",
  "1K",
  "2K",
  "4K",
  "8K",
  "16K"
 ],
 "eq": {
  "flat": {
   "name": "Plano (Flat)",
   "bands": [
    0.0,
    0.0,
    0.0,
    0.0,
    0.0,
    0.0,
    0.0,
    0.0,
    0.0,
    0.0
   ],
   "preamp": 0.0
  },
  "disco_signature": {
   "name": "Disco Signature",
   "bands": [
    3.5,
    2.5,
    1.5,
    0.0,
    -0.5,
    0.5,
    2.0,
    3.0,
    3.5,
    2.5
   ],
   "preamp": 0.0
  },
  "bass_boost": {
   "name": "Graves Profundos",
   "bands": [
    7.5,
    6.5,
    4.5,
    2.0,
    0.0,
    -0.5,
    0.0,
    1.0,
    1.5,
    1.0
   ],
   "preamp": -1.5
  },
  "rock": {
   "name": "Rock",
   "bands": [
    4.5,
    3.5,
    2.0,
    -1.0,
    -1.5,
    0.5,
    2.5,
    4.0,
    4.5,
    4.0
   ],
   "preamp": -0.5
  },
  "pop": {
   "name": "Pop",
   "bands": [
    -1.0,
    1.5,
    3.5,
    4.0,
    2.0,
    -0.5,
    -1.0,
    1.0,
    2.5,
    3.0
   ],
   "preamp": 0.0
  },
  "electronic": {
   "name": "Electrónica / EDM",
   "bands": [
    5.5,
    4.5,
    2.0,
    -1.0,
    -1.5,
    1.0,
    2.5,
    3.5,
    5.0,
    5.5
   ],
   "preamp": -1.0
  },
  "jazz": {
   "name": "Jazz",
   "bands": [
    2.5,
    1.5,
    0.5,
    1.5,
    -1.0,
    0.5,
    2.0,
    2.5,
    3.0,
    2.5
   ],
   "preamp": 0.0
  },
  "classical": {
   "name": "Clásica",
   "bands": [
    3.0,
    2.0,
    1.0,
    0.0,
    0.0,
    0.0,
    -1.0,
    1.5,
    3.0,
    4.0
   ],
   "preamp": 0.0
  },
  "vocal": {
   "name": "Vocal / Acústica",
   "bands": [
    -2.0,
    -1.5,
    0.0,
    2.5,
    4.5,
    4.5,
    3.0,
    1.5,
    0.5,
    -0.5
   ],
   "preamp": 0.0
  },
  "hip_hop": {
   "name": "Hip-Hop / Urbana",
   "bands": [
    6.0,
    5.0,
    2.5,
    0.5,
    -1.0,
    -0.5,
    1.5,
    2.5,
    3.5,
    3.0
   ],
   "preamp": -1.0
  },
  "treble_boost": {
   "name": "Brillo / Agudos",
   "bands": [
    -1.0,
    -0.5,
    0.0,
    0.5,
    1.0,
    2.0,
    4.0,
    5.5,
    6.5,
    7.0
   ],
   "preamp": -0.5
  },
  "late_night": {
   "name": "Modo Nocturno",
   "bands": [
    3.0,
    2.5,
    1.0,
    0.0,
    1.0,
    1.5,
    1.0,
    0.5,
    0.0,
    -1.0
   ],
   "preamp": 0.0
  }
 },
 "room": {
  "none": {
   "name": "Original (Sin Efecto)",
   "description": "Audio directo sin reverberación ni espacialidad.",
   "room_size": 0.0,
   "damping": 0.5,
   "wet_level": 0.0,
   "dry_level": 1.0,
   "width": 1.0,
   "delay_seconds": 0.0,
   "delay_feedback": 0.0,
   "delay_mix": 0.0,
   "chorus_mix": 0.0,
   "compressor": false
  },
  "studio": {
   "name": "Estudio",
   "description": "Sala tratada acústicamente con calidez y pegada.",
   "room_size": 0.22,
   "damping": 0.72,
   "wet_level": 0.14,
   "dry_level": 0.92,
   "width": 0.7,
   "delay_seconds": 0.012,
   "delay_feedback": 0.05,
   "delay_mix": 0.04,
   "chorus_mix": 0.0,
   "compressor": true
  },
  "small_room": {
   "name": "Habitación Íntima",
   "description": "Acústica cercana de cuarto pequeño y acogedor.",
   "room_size": 0.34,
   "damping": 0.65,
   "wet_level": 0.22,
   "dry_level": 0.88,
   "width": 0.8,
   "delay_seconds": 0.02,
   "delay_feedback": 0.08,
   "delay_mix": 0.06,
   "chorus_mix": 0.0,
   "compressor": false
  },
  "large_hall": {
   "name": "Salón Grande",
   "description": "Reverberación amplia y rica de auditorio.",
   "room_size": 0.72,
   "damping": 0.45,
   "wet_level": 0.34,
   "dry_level": 0.82,
   "width": 0.95,
   "delay_seconds": 0.045,
   "delay_feedback": 0.14,
   "delay_mix": 0.1,
   "chorus_mix": 0.05,
   "compressor": false
  },
  "stadium": {
   "name": "Estadio",
   "description": "Espacio masivo con eco abierto y amplitud estéreo.",
   "room_size": 0.94,
   "damping": 0.28,
   "wet_level": 0.46,
   "dry_level": 0.76,
   "width": 1.0,
   "delay_seconds": 0.115,
   "delay_feedback": 0.22,
   "delay_mix": 0.18,
   "chorus_mix": 0.1,
   "compressor": true
  },
  "concert": {
   "name": "Concierto en Vivo",
   "description": "Energía de escenario abierto con presencia frontal.",
   "room_size": 0.82,
   "damping": 0.38,
   "wet_level": 0.38,
   "dry_level": 0.8,
   "width": 1.0,
   "delay_seconds": 0.068,
   "delay_feedback": 0.16,
   "delay_mix": 0.14,
   "chorus_mix": 0.12,
   "compressor": true
  },
  "cathedral": {
   "name": "Catedral",
   "description": "Cola de reverberación extensa y envolvente.",
   "room_size": 0.98,
   "damping": 0.2,
   "wet_level": 0.56,
   "dry_level": 0.68,
   "width": 1.0,
   "delay_seconds": 0.088,
   "delay_feedback": 0.2,
   "delay_mix": 0.14,
   "chorus_mix": 0.08,
   "compressor": false
  },
  "club": {
   "name": "Club Nocturno",
   "description": "Ambiente cerrado con refuerzo de pegada.",
   "room_size": 0.52,
   "damping": 0.55,
   "wet_level": 0.28,
   "dry_level": 0.86,
   "width": 0.92,
   "delay_seconds": 0.028,
   "delay_feedback": 0.1,
   "delay_mix": 0.08,
   "chorus_mix": 0.06,
   "compressor": true
  },
  "surround_3d": {
   "name": "Espacio 3D",
   "description": "Amplitud estéreo tridimensional con chorus sutil.",
   "room_size": 0.62,
   "damping": 0.4,
   "wet_level": 0.28,
   "dry_level": 0.84,
   "width": 1.0,
   "delay_seconds": 0.034,
   "delay_feedback": 0.12,
   "delay_mix": 0.12,
   "chorus_mix": 0.26,
   "compressor": false
  }
 },
 "themes": {
  "disco_classic": {
   "name": "Disco Clásico",
   "primary": "#ff6a00",
   "secondary": "#ec008c",
   "tertiary": "#8e2de2",
   "glow": "rgba(236, 0, 140, 0.36)"
  },
  "metro_cyan": {
   "name": "Metro Cian",
   "primary": "#00e5ff",
   "secondary": "#0078d7",
   "tertiary": "#5e35b1",
   "glow": "rgba(0, 229, 255, 0.34)"
  },
  "neon_violet": {
   "name": "Neón Violeta",
   "primary": "#c43aff",
   "secondary": "#ff2a85",
   "tertiary": "#512da8",
   "glow": "rgba(196, 58, 255, 0.36)"
  },
  "emerald_pulse": {
   "name": "Pulso Esmeralda",
   "primary": "#00f5a0",
   "secondary": "#00d9f5",
   "tertiary": "#00796b",
   "glow": "rgba(0, 245, 160, 0.32)"
  },
  "crimson_sunset": {
   "name": "Atardecer Carmesí",
   "primary": "#ff3d00",
   "secondary": "#ff9100",
   "tertiary": "#d500f9",
   "glow": "rgba(255, 61, 0, 0.36)"
  },
  "album_dynamic": {
   "name": "Dinámico (Carátula)",
   "primary": "#ff6a00",
   "secondary": "#ec008c",
   "tertiary": "#6a1b9a",
   "glow": "rgba(236, 0, 140, 0.36)"
  },
  "holo": {
   "name": "Tornasol (Holográfico)",
   "primary": "#2bd9ff",
   "secondary": "#ff2a8a",
   "tertiary": "#7a5cff",
   "glow": "rgba(43, 217, 255, 0.36)"
  }
 },
 "default_config": {
  "folders": [],
  "disabled_folders": [],
  "volume": 0.85,
  "muted": false,
  "shuffle": false,
  "repeat": "all",
  "speed": 1.0,
  "pitch_semitones": 0.0,
  "link_speed_pitch": false,
  "eq_enabled": true,
  "eq_preset": "disco_signature",
  "eq_preamp": 0.0,
  "eq_bands": [
   3.5,
   2.5,
   1.5,
   0.0,
   -0.5,
   0.5,
   2.0,
   3.0,
   3.5,
   2.5
  ],
  "custom_eq_presets": {},
  "room_preset": "none",
  "room_params": {
   "name": "Original (Sin Efecto)",
   "description": "Audio directo sin reverberación ni espacialidad.",
   "room_size": 0.0,
   "damping": 0.5,
   "wet_level": 0.0,
   "dry_level": 1.0,
   "width": 1.0,
   "delay_seconds": 0.0,
   "delay_feedback": 0.0,
   "delay_mix": 0.0,
   "chorus_mix": 0.0,
   "compressor": false
  },
  "theme": "disco_classic",
  "animated_bg": true,
  "compact_mode": false,
  "pins": [],
  "history": [],
  "favorites": [],
  "last_track_id": null,
  "resume": null,
  "resume_playback": true,
  "perfect_slow": false,
  "loose_files": [],
  "ui_prefs": {}
 }
};
