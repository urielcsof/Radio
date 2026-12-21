import JSZip from 'jszip';
import type { ExtensionFileEntry } from '../types/radio';

export const EXTENSION_FILES: ExtensionFileEntry[] = [
  {
    path: 'manifest.json',
    label: 'manifest.json',
    role: 'Manifest V3 con permisos mínimos (storage, offscreen) y host_permissions solo para *.api.radio-browser.info',
    kind: 'code',
    language: 'json',
  },
  {
    path: 'background.js',
    label: 'background.js',
    role: 'Service Worker: única fuente de verdad del estado, único acceso a chrome.storage.local, puertos largos y ciclo offscreen',
    kind: 'code',
    language: 'javascript',
  },
  {
    path: 'offscreen.html',
    label: 'offscreen.html',
    role: 'Documento offscreen minimalista para audio persistente (sin código remoto ni librerías externas)',
    kind: 'code',
    language: 'html',
  },
  {
    path: 'offscreen.js',
    label: 'offscreen.js',
    role: 'Audio directo + elemento separado analizado CORS-seguro, detección de ceros, Media Session y avisos HLS/HTTPS',
    kind: 'code',
    language: 'javascript',
  },
  {
    path: 'popup.html',
    label: 'popup.html',
    role: 'Interfaz accesible de 400×600 px con icon.svg e interruptor opcional para estaciones sin HTTPS',
    kind: 'code',
    language: 'html',
  },
  {
    path: 'popup.css',
    label: 'popup.css',
    role: 'Tema oscuro electrónico, glassmorphism sutil, tipografía grotesca del sistema y prefers-reduced-motion',
    kind: 'code',
    language: 'css',
  },
  {
    path: 'popup.js',
    label: 'popup.js',
    role: 'UI pura conectada por chrome.runtime.connect, debounce 300 ms, paginación de 50 y textContent anti-XSS',
    kind: 'code',
    language: 'javascript',
  },
  {
    path: 'js/api.js',
    label: 'js/api.js',
    role: 'Cliente Radio Browser con espejos de1/de2/nl1/at1, timeout 6 s, stationuuid y url_resolved',
    kind: 'code',
    language: 'javascript',
  },
  {
    path: 'js/storage.js',
    label: 'js/storage.js',
    role: 'Módulo exclusivo del Service Worker para chrome.storage.local y validación estricta de importación JSON',
    kind: 'code',
    language: 'javascript',
  },
  {
    path: 'js/visualizer.js',
    label: 'js/visualizer.js',
    role: 'Ecualizador neón en Canvas 2D con interpolación fluida y transición orgánica anti-CORS',
    kind: 'code',
    language: 'javascript',
  },
  {
    path: 'js/ui.js',
    label: 'js/ui.js',
    role: 'Avatares locales por gradiente, formateo limpio de metadatos y creación DOM segura sin innerHTML',
    kind: 'code',
    language: 'javascript',
  },
  {
    path: 'icon.svg',
    label: 'icon.svg',
    role: 'Icono vectorial de ondas de radio neón sobre fondo oscuro usado en la interfaz',
    kind: 'code',
    language: 'xml',
  },
  {
    path: 'generar-iconos.html',
    label: 'generar-iconos.html',
    role: 'Generador local en canvas para descargar icon-16/32/48/128.png con un clic',
    kind: 'code',
    language: 'html',
  },
  {
    path: 'README.md',
    label: 'README.md',
    role: 'Guía rápida de instalación sin empaquetar y notas de arquitectura Manifest V3',
    kind: 'code',
    language: 'markdown',
  },
  {
    path: 'icons/icon-16.png',
    label: 'icons/icon-16.png',
    role: 'Icono 16×16 pre-generado (barra de Chrome)',
    kind: 'image',
  },
  {
    path: 'icons/icon-32.png',
    label: 'icons/icon-32.png',
    role: 'Icono 32×32 pre-generado (HiDPI)',
    kind: 'image',
  },
  {
    path: 'icons/icon-48.png',
    label: 'icons/icon-48.png',
    role: 'Icono 48×48 pre-generado (chrome://extensions)',
    kind: 'image',
  },
  {
    path: 'icons/icon-128.png',
    label: 'icons/icon-128.png',
    role: 'Icono 128×128 pre-generado (Media Session e instalación)',
    kind: 'image',
  },
];

/**
 * Empaqueta todos los archivos reales de /public/extension/ en un ZIP
 * listo para descomprimir y cargar en chrome://extensions.
 */
export async function downloadExtensionZip(): Promise<void> {
  const zip = new JSZip();
  const rootFolder = zip.folder('ondapulse-radio-mv3');
  if (!rootFolder) throw new Error('No se pudo inicializar el paquete ZIP.');

  await Promise.all(
    EXTENSION_FILES.map(async (entry) => {
      const response = await fetch(`/extension/${entry.path}`);
      if (!response.ok) {
        throw new Error(`No se pudo empaquetar ${entry.path}`);
      }
      if (entry.kind === 'image') {
        const buffer = await response.arrayBuffer();
        rootFolder.file(entry.path, buffer);
      } else {
        const text = await response.text();
        rootFolder.file(entry.path, text);
      }
    })
  );

  const blob = await zip.generateAsync({
    type: 'blob',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'ondapulse-chrome-extension-v2-mv3.zip';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}
