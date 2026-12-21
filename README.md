# OndaPulse — Radio por Internet

Extensión de Chrome gratuita para descubrir, buscar y escuchar estaciones de radio por internet, con ecualizador visual electrónico y reproducción continua: la música sigue sonando aunque cierres el popup.

## Qué hace

- **Miles de estaciones** del mundo y de México, buscables desde el popup de la extensión.
- **Favoritos** guardados en tu navegador, sin cuentas ni registro.
- **Ecualizador visual electrónico** que reacciona con el audio.
- **Reproducción continua:** el audio vive fuera del popup, así que sigue sonando aunque lo cierres o cambies de pestaña.
- **Sin servidor propio, sin base de datos y sin claves API.** Las estaciones se consultan en el directorio público de radio-browser.info.
- **Permisos mínimos:** solo `storage` y `offscreen`, y acceso limitado a `https://*.api.radio-browser.info/*`.

## Instalación (modo desarrollador)

La extensión vive en la carpeta `public/extension` de este repositorio.

1. Descarga o clona este repositorio.
2. En Chrome abre `chrome://extensions` y activa el **Modo de desarrollador**.
3. Pulsa **Cargar descomprimida** y selecciona la carpeta `public/extension`.
4. Fija OndaPulse en la barra de herramientas y ábrela para escuchar.

Si faltan los iconos PNG, abre `public/extension/generar-iconos.html` en tu navegador, pulsa **Descargar los 4 iconos PNG** y guárdalos dentro de `public/extension/icons/` antes de cargar la extensión.

## Stack

- Extensión Manifest V3: popup de interfaz, service worker de estado y documento offscreen con el audio.
- Tablero web en React 19 + TypeScript + Vite para probar la experiencia antes de instalar.

## Autor

Uriel Chávez — [github.com/urielcsof](https://github.com/urielcsof) · [urielcsof.github.io](https://urielcsof.github.io)

## Aviso de responsabilidad (disclaimer)

Este software se entrega «tal cual», como herramienta de reproducción y apoyo. Las estaciones, sus transmisiones y su disponibilidad pertenecen a sus respectivos propietarios y pueden cambiar, fallar o dejar de estar disponibles sin aviso; nada garantiza el 100 % de la disponibilidad ni de la seguridad de la información.

El autor no se hace responsable por el uso que se le dé a este software, ni por fallas, errores, omisiones, contenidos de terceros o decisiones tomadas a partir de su uso. La verificación final es responsabilidad exclusiva de quien lo usa.

Al usar este software aceptas estas condiciones. Consulta el archivo [LICENSE](LICENSE) para los términos completos de la licencia.
