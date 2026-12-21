# OndaPulse v2 — Extensión de Chrome (Manifest V3)

Reproductor de radio por internet gratuito, sin servidor propio, sin base de datos y sin claves API.

## Instalación sin empaquetar en Google Chrome

1. Descomprime la carpeta `ondapulse-radio-mv3` en una ubicación permanente.
2. **Iconos PNG**: el paquete ZIP ya incluye `icons/icon-16.png`, `icon-32.png`, `icon-48.png` y `icon-128.png`. Si copias manualmente solo los archivos de texto y faltan los PNG, Chrome rechazará la carga del `manifest.json` indicando que no encuentra `icons/icon-16.png`: abre `generar-iconos.html` en tu navegador, pulsa **Descargar los 4 iconos PNG** y guárdalos dentro de `icons/` antes de cargar la extensión.
3. Abre `chrome://extensions` y activa **Modo de desarrollador** arriba a la derecha.
4. Haz clic en **Cargar extensión sin empaquetar** y elige la carpeta `ondapulse-radio-mv3`.
5. Fija OndaPulse en la barra de herramientas de Chrome y ábrela.

## Arquitectura verificada (3 contextos separados)

- **`popup.html / popup.css / popup.js`**: solo interfaz (400×600 px, sin `<audio>` ni `chrome.storage`). Se conecta mediante `chrome.runtime.connect({ name: 'popup' })`.
- **`background.js` (Service Worker)**: única fuente de verdad del estado y único acceso a `chrome.storage.local`. Reconstruye estado al despertar consultando storage + offscreen activo y recrea el offscreen automáticamente tras el cierre de ~30 s sin audio.
- **`offscreen.html / offscreen.js`**: contiene el `<audio>` directo, el elemento analizado separado para Web Audio API (descartable si falla CORS o devuelve ceros sostenidos) y la integración con Media Session API.
- **Permisos mínimos**: solo `storage`, `offscreen` y `host_permissions` limitado a `https://*.api.radio-browser.info/*`.
- **HLS y HTTP**: no incluye `hls.js` externo en v2; las emisoras HLS se marcan y avisan explícitamente si el navegador no las soporta de forma nativa. Por defecto filtra `is_https=true` con interruptor opcional para incluir estaciones sin HTTPS.
