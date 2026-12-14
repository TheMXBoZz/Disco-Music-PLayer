<div align="center">

# Disco Music Player

**Reproductor de música para Android, gratis y de código abierto.**
Estética Metro, karaoke con letras sincronizadas, ecualizador de 10 bandas y efectos de sala.
Sin anuncios, sin cuentas y sin rastreo: tu música se queda en tu teléfono.

*Este proyecto nace del recuerdo nostálgico de los reproductores antiguos y de su diseño visual, nada simplista.
Es un reproductor como yo personalmente imaginaba que debía ser.*

*Gracias por probarlo, ¡espero que sea de su agrado! :D*

![Android](https://img.shields.io/badge/Android-8.0%2B-3DDC84?logo=android&logoColor=white)
![Versión](https://img.shields.io/badge/versión-1.5.0-ff6a00)
![Licencia](https://img.shields.io/badge/licencia-GPL--3.0-blue)

<img src="docs/screenshots/reproduciendo.jpg" width="200" alt="Reproduciendo" />
<img src="docs/screenshots/albumes.jpg" width="200" alt="Álbumes" />
<img src="docs/screenshots/ecualizador.jpg" width="200" alt="Ecualizador" />
<img src="docs/screenshots/acerca-de.jpg" width="200" alt="Acerca de" />

</div>

## Qué hace

- **Toda tu música en un lugar**: lee las canciones del teléfono y también carpetas que tú elijas. Oculta las que no quieras ver (WhatsApp, grabaciones…).
- **Karaoke**: letras sincronizadas que se iluminan palabra por palabra (LRCLIB), con avisos de intro y partes instrumentales.
- **Ecualizador de 10 bandas** (32 Hz – 16 kHz) con preamp, curva en vivo, 12 presets y presets propios.
- **Efectos de sala**: estudio, salón grande, estadio, concierto, catedral, club… con reverb, delay, chorus y compresor, sin bajar el volumen.
- **Velocidad y tono** independientes, modo vinilo y **Perfect Slow** (0.90x) en un toque.
- **Espectro y forma de onda reales** de lo que estás escuchando.
- **Segundo plano**: sigue sonando con la pantalla apagada, con controles y carátula en la notificación y la pantalla de bloqueo.
- **Cola editable**, aleatorio real, temporizador para dormir y reanudar mixes largos donde te quedaste.
- **Carátulas** de iTunes y Deezer, o elige tu propia imagen para cada canción.
- **Calidad visible**: formato, bits y frecuencia de cada pista (`FLAC · 24-bit / 48 kHz`, **HI-RES**).
- **Temas animados** y colores propios, incluido uno que toma los colores de la carátula.

## Instalar

Descarga el APK más reciente en [**Releases**](../../releases), cópialo al teléfono y ábrelo
(Android te pedirá permitir "instalar apps desconocidas").

## Compilar

1. Abre la carpeta del proyecto en **Android Studio** (*File > Open*).
2. Espera a que termine *Gradle sync*.
3. *Build > Build App Bundle(s) / APK(s) > Build APK(s)*.
4. El APK queda en `app/build/outputs/apk/debug/`.

Requisitos: Android Studio reciente con JDK 17. La app funciona en Android 8.0 (API 26) o superior.

## Cómo está hecho

| Parte | Qué hace |
|---|---|
| `MainActivity` | WebView con la interfaz, permisos, selectores de archivos y botón atrás. |
| `PlaybackService` | ExoPlayer (Media3) + MediaSession: reproducción en segundo plano; la cola vive aquí. |
| `DiscoDsp` | EQ, reverb, delay, chorus, compresor, limitador y espectro. |
| `MusicLibrary` | Biblioteca MediaStore, carpetas propias, archivos sueltos y carátulas. |
| `NativeBridge` | Puente `window.DiscoAndroid` entre Java y JavaScript. |
| `assets/ui/` | La interfaz (HTML/CSS/JS). `android-bridge.js` implementa la API que usa `app.js`. |

## Apoya el proyecto

Disco es gratis y siempre lo será. Si te gusta y quieres que siga creciendo, una donación ayuda
muchísimo *(enlace de donaciones muy pronto)*. También puedes dejar una ⭐ en el repo o
reportar errores en [Issues](../../issues).

## Yo

[@TheMXBoZz](https://github.com/TheMXBoZz) · TikTok: [@anime.3d.m](https://www.tiktok.com/@anime.3d.m)

## Créditos

- *Audio EQ Cookbook* — Robert Bristow-Johnson (fórmulas del ecualizador)
- Freeverb — Jezar at Dreampoint · dominio público (algoritmo del reverb)
- [LRCLIB](https://lrclib.net) — letras sincronizadas
- iTunes Search API (Apple) y Deezer API — búsqueda de carátulas

Las letras y carátulas pertenecen a sus autores; la app solo las busca para mostrarlas en el teléfono.

<sub>Algunas funciones y mejoras de estabilidad se desarrollaron con apoyo de herramientas de inteligencia artificial.</sub>
