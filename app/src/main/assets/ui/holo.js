/* Disco Music Player — modo Tornasol (holográfico)
 *
 * Los colores de la interfaz se mueven como una lámina holográfica:
 *  - En el celular responden a la inclinación (sensor de orientación).
 *  - En la PC (o si no hay sensor) siguen al mouse y, quietos, cambian despacio solos.
 * Todos los colores salen de --accent-1/2/3, así que botones, espectro, onda, fondo y
 * menú cambian juntos. Encima va una capa de "foil" arcoíris y un brillo que sigue la luz.
 */
(function () {
  "use strict";
  const root = document.documentElement;
  const clamp = (v) => Math.max(-1, Math.min(1, v));

  let active = false;
  let raf = 0;
  let last = 0;
  // target tilt (from sensor or mouse) and smoothed tilt, both in -1..1
  let gx = 0, gy = 0, tx = 0, ty = 0;
  let base = null;
  let lastSensor = 0;
  let lastHue = -1;

  const layer = document.createElement("div");
  layer.className = "holo-layer";
  layer.setAttribute("aria-hidden", "true");
  layer.innerHTML = '<div class="holo-foil"></div><div class="holo-shine"></div>';
  const foil = layer.firstChild;

  function onOrientation(e) {
    if (e.beta == null || e.gamma == null) return;
    lastSensor = performance.now();
    const b = e.beta, g = e.gamma;
    if (!base) base = { b, g };
    // the "neutral" angle follows slowly how you hold the phone, so any position works
    base.b += (b - base.b) * 0.006;
    base.g += (g - base.g) * 0.006;
    gx = clamp((g - base.g) / 28);
    gy = clamp((b - base.b) / 28);
  }

  function onPointer(e) {
    if (performance.now() - lastSensor < 1500) return; // the sensor wins on phones
    gx = clamp((e.clientX / window.innerWidth) * 2 - 1);
    gy = clamp((e.clientY / window.innerHeight) * 2 - 1);
  }

  function hsl(h, s, l) {
    return `hsl(${Math.round(((h % 360) + 360) % 360)}, ${s}%, ${l}%)`;
  }

  function frame(now) {
    raf = requestAnimationFrame(frame);
    if (document.hidden) return;
    if (now - last < 28) return; // ~35 fps is plenty and keeps the phone cool
    const dt = Math.min(0.1, (now - last) / 1000 || 0.03);
    last = now;
    const k = 1 - Math.exp(-dt / 0.14);
    tx += (gx - tx) * k;
    ty += (gy - ty) * k;

    // hue: tilt sweeps the rainbow, plus a slow drift so it is alive when still
    const hue = 205 + tx * 150 + ty * 95 + (now / 1000) * 5;
    const moved = Math.abs(hue - lastHue) > 0.4;
    if (moved) {
      lastHue = hue;
      const s = root.style;
      s.setProperty("--accent-1", hsl(hue, 96, 62));
      s.setProperty("--accent-2", hsl(hue + 70, 94, 62));
      s.setProperty("--accent-3", hsl(hue + 150, 88, 58));
      s.setProperty("--accent-glow", `hsla(${Math.round(hue + 70) % 360}, 94%, 62%, 0.38)`);
      s.setProperty("--holo-x", `${(50 + tx * 45).toFixed(1)}%`);
      s.setProperty("--holo-y", `${(50 + ty * 45).toFixed(1)}%`);
      s.setProperty("--holo-angle", `${(115 + tx * 40).toFixed(1)}deg`);
    }
    // the foil slides under the "light" (compositor-only transform)
    foil.style.transform = `translate3d(${(tx * 18).toFixed(2)}%, ${(ty * 18).toFixed(2)}%, 0) rotate(${(tx * 6).toFixed(2)}deg)`;
  }

  function start() {
    if (active) return;
    active = true;
    base = null;
    last = 0;
    lastHue = -1;
    document.body.appendChild(layer);
    document.body.classList.add("holo-on");
    window.addEventListener("deviceorientation", onOrientation);
    window.addEventListener("pointermove", onPointer, { passive: true });
    raf = requestAnimationFrame(frame);
  }

  function stop() {
    if (!active) return;
    active = false;
    cancelAnimationFrame(raf);
    window.removeEventListener("deviceorientation", onOrientation);
    window.removeEventListener("pointermove", onPointer);
    layer.remove();
    document.body.classList.remove("holo-on");
    ["--holo-x", "--holo-y", "--holo-angle"].forEach((v) => root.style.removeProperty(v));
  }

  window.DiscoHolo = {
    start,
    stop,
    get active() {
      return active;
    },
  };
})();
