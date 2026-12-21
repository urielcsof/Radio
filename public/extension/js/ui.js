/**
 * OndaPulse v2 — Utilidades de UI seguras contra XSS
 *
 * Todo dato de terceros (nombres, etiquetas, países, idiomas) se inserta
 * exclusivamente mediante textContent, jamás con innerHTML.
 */

const PALETTE_PAIRS = [
  ['#0E7490', '#6D28D9'],
  ['#1D4ED8', '#7E22CE'],
  ['#0F766E', '#4D7C0F'],
  ['#0369A1', '#4338CA'],
  ['#6D28D9', '#0891B2'],
  ['#4D7C0F', '#0E7490'],
];

function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function getStationInitials(name) {
  const cleaned = String(name || 'FM')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .trim();
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    return (words[0][0] + words[1][0]).toUpperCase();
  }
  return (cleaned.slice(0, 2) || 'FM').toUpperCase();
}

/**
 * Crea un avatar local generado por gradiente + iniciales y carga el favicon si existe y es válido.
 */
export function createStationAvatar(station, sizeClass = 'station-avatar') {
  const wrapper = document.createElement('div');
  wrapper.className = sizeClass;

  const pair =
    PALETTE_PAIRS[
      hashString(station?.stationuuid || station?.name || 'radio') % PALETTE_PAIRS.length
    ];
  wrapper.style.background = `linear-gradient(135deg, ${pair[0]}, ${pair[1]})`;

  const fallback = document.createElement('span');
  fallback.className = 'avatar-fallback';
  fallback.textContent = getStationInitials(station?.name);
  fallback.setAttribute('aria-hidden', 'true');
  wrapper.appendChild(fallback);

  if (station?.favicon && /^https?:\/\//i.test(station.favicon)) {
    const img = document.createElement('img');
    img.src = station.favicon;
    img.alt = `Logotipo de ${station.name || 'estación'}`;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.className = 'avatar-img';

    img.addEventListener('load', () => {
      if (img.naturalWidth > 4 && img.naturalHeight > 4) {
        img.classList.add('loaded');
        fallback.style.opacity = '0';
      }
    });

    img.addEventListener('error', () => {
      img.remove();
      fallback.style.opacity = '1';
    });

    wrapper.appendChild(img);
  }

  return wrapper;
}

/**
 * Crea un icono SVG estático de estrella sin depender de innerHTML.
 */
export function createStarSvg() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const poly = document.createElementNS(ns, 'polygon');
  poly.setAttribute(
    'points',
    '12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2'
  );
  svg.appendChild(poly);
  return svg;
}

/**
 * Formatea metadatos como texto limpio con separadores · (sin cápsulas/pills).
 */
export function formatStationMeta(station) {
  const parts = [];
  if (station.country) parts.push(station.country);
  if (station.language) {
    const firstLang = station.language.split(',')[0].trim();
    if (firstLang) parts.push(firstLang.charAt(0).toUpperCase() + firstLang.slice(1));
  }
  if (station.hls === 1) {
    parts.push('HLS');
  } else if (station.codec || station.bitrate) {
    const tech = [station.codec, station.bitrate ? `${station.bitrate} kbps` : '']
      .filter(Boolean)
      .join(' ');
    if (tech) parts.push(tech);
  }
  if (station.isHttps === false) {
    parts.push('Sin HTTPS');
  }
  if (station.votes > 0) {
    parts.push(`${formatCompactNumber(station.votes)} votos`);
  }
  return parts.join(' · ');
}

export function formatTagsLine(station) {
  if (!station.tags) return '';
  return station.tags
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 3)
    .join(' · ');
}

export function formatCompactNumber(num) {
  const n = Number(num) || 0;
  if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

let toastTimer = null;
export function showToast(toastEl, message, tone = 'info') {
  if (!toastEl) return;
  clearTimeout(toastTimer);
  toastEl.textContent = message;
  toastEl.dataset.tone = tone;
  toastEl.classList.add('visible');
  toastTimer = setTimeout(() => {
    toastEl.classList.remove('visible');
  }, 3400);
}
