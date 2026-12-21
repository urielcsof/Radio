/**
 * OndaPulse v2 — Cliente de la API pública de Radio Browser
 *
 * - Lista conocida de espejos (de1, de2, nl1, at1 en *.api.radio-browser.info).
 * - Sin resolución DNS ni header prohibido User-Agent en fetch.
 * - Inicia por el último espejo guardado (o uno al azar) y rota silenciosamente si
 *   falla o tarda más de 6 segundos (AbortController).
 * - Usa /json/stations/search con parámetros reales, siempre con limit=50 y paginación offset.
 * - Identifica cada estación por stationuuid y reproduce url_resolved.
 */

export const KNOWN_MIRRORS = [
  'https://de1.api.radio-browser.info',
  'https://de2.api.radio-browser.info',
  'https://nl1.api.radio-browser.info',
  'https://at1.api.radio-browser.info',
];

const TIMEOUT_MS = 6000;
export const PAGE_LIMIT = 50;

let mirrorOrder = shuffleMirrors(KNOWN_MIRRORS);
let currentMirrorIndex = 0;
let mirrorSuccessCallback = null;

function shuffleMirrors(list) {
  const arr = [...list];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Configura el espejo preferido recordado en chrome.storage.local y el callback para persistirlo.
 */
export function configureMirrorPersistence(preferredMirror, onMirrorSuccess) {
  mirrorSuccessCallback = typeof onMirrorSuccess === 'function' ? onMirrorSuccess : null;
  if (preferredMirror && KNOWN_MIRRORS.includes(preferredMirror)) {
    const rest = shuffleMirrors(KNOWN_MIRRORS.filter((m) => m !== preferredMirror));
    mirrorOrder = [preferredMirror, ...rest];
    currentMirrorIndex = 0;
  }
}

/**
 * Realiza una petición GET rotando automáticamente entre espejos con timeout de 6 segundos.
 */
async function fetchMirrorJson(pathAndQuery, externalSignal) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new Error('Sin conexión a internet. Verifica tu red para explorar estaciones.');
  }

  let lastError = null;

  for (let attempt = 0; attempt < mirrorOrder.length; attempt++) {
    const idx = (currentMirrorIndex + attempt) % mirrorOrder.length;
    const baseUrl = mirrorOrder[idx];
    const url = `${baseUrl}${pathAndQuery}`;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);
    const onExternalAbort = () => controller.abort();

    if (externalSignal) {
      if (externalSignal.aborted) {
        clearTimeout(timeoutId);
        throw new DOMException('Petición cancelada', 'AbortError');
      }
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
      clearTimeout(timeoutId);
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);

      if (!response.ok) {
        lastError = new Error(`HTTP ${response.status}`);
        continue;
      }

      const data = await response.json();
      currentMirrorIndex = idx;
      if (mirrorSuccessCallback) {
        mirrorSuccessCallback(baseUrl);
      }
      return data;
    } catch (err) {
      clearTimeout(timeoutId);
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
      if (externalSignal?.aborted) {
        throw err;
      }
      lastError = err;
    }
  }

  throw new Error(
    lastError?.name === 'AbortError'
      ? 'Los servidores de Radio Browser tardaron más de 6 segundos en responder.'
      : 'No se pudo conectar con Radio Browser en este momento. Intenta nuevamente.'
  );
}

export function isSafeHttpUrl(url) {
  try {
    const parsed = new URL(String(url || ''));
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Normaliza cada estación usando stationuuid y url_resolved.
 */
function normalizeStation(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const uuid = String(raw.stationuuid || '').trim();
  const resolved = String(raw.url_resolved || '').trim();
  if (!uuid || !isSafeHttpUrl(resolved)) return null;

  const isHls = Number(raw.hls) === 1 || resolved.toLowerCase().includes('.m3u8');

  return {
    stationuuid: uuid,
    name: String(raw.name || 'Estación sin nombre').trim(),
    url_resolved: resolved,
    homepage: isSafeHttpUrl(raw.homepage) ? String(raw.homepage) : '',
    favicon: isSafeHttpUrl(raw.favicon) ? String(raw.favicon) : '',
    tags: String(raw.tags || '')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean)
      .slice(0, 5)
      .join(', '),
    country: String(raw.country || '').trim(),
    countrycode: String(raw.countrycode || '').trim().toUpperCase(),
    language: String(raw.language || '').trim(),
    codec: String(raw.codec || '').trim().toUpperCase(),
    bitrate: Number(raw.bitrate) || 0,
    votes: Number(raw.votes) || 0,
    clickcount: Number(raw.clickcount) || 0,
    hls: isHls ? 1 : 0,
    isHttps: resolved.toLowerCase().startsWith('https://'),
  };
}

/**
 * Deduplica por stationuuid (y evita duplicados si llegan en páginas consecutivas).
 */
export function deduplicateByUuid(rawList, seenUuids = new Set()) {
  const result = [];
  for (const item of rawList) {
    const clean = normalizeStation(item);
    if (!clean) continue;
    if (seenUuids.has(clean.stationuuid)) continue;
    seenUuids.add(clean.stationuuid);
    result.push(clean);
  }
  return result;
}

/**
 * Búsqueda avanzada real sobre /json/stations/search en bloques de 50.
 */
export async function searchStations(
  {
    name = '',
    countrycode = '',
    tag = '',
    language = '',
    codec = '',
    bitrateMin = 0,
    includeHttp = false,
    order = 'clickcount', // clickcount | votes | bitrate | name | random
    offset = 0,
    limit = PAGE_LIMIT,
  } = {},
  signal
) {
  const safeLimit = Math.max(1, Math.min(PAGE_LIMIT, Number(limit) || PAGE_LIMIT));
  const safeOrder = ['clickcount', 'votes', 'bitrate', 'name', 'random'].includes(order)
    ? order
    : 'clickcount';

  const params = new URLSearchParams();
  params.set('hidebroken', 'true');
  params.set('limit', String(safeLimit));
  params.set('offset', String(Math.max(0, Number(offset) || 0)));
  params.set('order', safeOrder);
  params.set('reverse', safeOrder === 'name' ? 'false' : 'true');

  // Por defecto solo estaciones HTTPS; si el usuario activa el interruptor se omiten restricciones TLS
  if (!includeHttp) {
    params.set('is_https', 'true');
  }

  if (name.trim()) params.set('name', name.trim());
  if (countrycode.trim()) params.set('countrycode', countrycode.trim().toUpperCase());
  if (tag.trim()) params.set('tag', tag.trim().toLowerCase());
  if (language.trim()) params.set('language', language.trim().toLowerCase());
  if (codec.trim()) params.set('codec', codec.trim().toUpperCase());
  if (Number(bitrateMin) > 0) params.set('bitrateMin', String(Number(bitrateMin)));

  const raw = await fetchMirrorJson(`/json/stations/search?${params.toString()}`, signal);
  return deduplicateByUuid(Array.isArray(raw) ? raw : []);
}

/**
 * Obtiene catálogos reales de países, géneros/etiquetas e idiomas desde la API con limit explícito.
 */
export async function fetchFilterFacets(signal) {
  const [countriesRes, tagsRes, langsRes] = await Promise.allSettled([
    fetchMirrorJson(
      '/json/countries?order=stationcount&reverse=true&hidebroken=true&limit=80',
      signal
    ),
    fetchMirrorJson(
      '/json/tags?order=stationcount&reverse=true&hidebroken=true&limit=70',
      signal
    ),
    fetchMirrorJson(
      '/json/languages?order=stationcount&reverse=true&hidebroken=true&limit=60',
      signal
    ),
  ]);

  return {
    countries:
      countriesRes.status === 'fulfilled' && Array.isArray(countriesRes.value)
        ? countriesRes.value
            .filter((c) => c?.iso_3166_1 && c?.name && Number(c.stationcount) > 10)
            .map((c) => ({
              code: String(c.iso_3166_1).toUpperCase(),
              name: String(c.name),
              count: Number(c.stationcount) || 0,
            }))
        : [],
    tags:
      tagsRes.status === 'fulfilled' && Array.isArray(tagsRes.value)
        ? tagsRes.value
            .filter((t) => t?.name && String(t.name).length <= 26 && Number(t.stationcount) > 25)
            .map((t) => ({
              name: String(t.name),
              count: Number(t.stationcount) || 0,
            }))
        : [],
    languages:
      langsRes.status === 'fulfilled' && Array.isArray(langsRes.value)
        ? langsRes.value
            .filter((l) => l?.name && String(l.name).length <= 26 && Number(l.stationcount) > 25)
            .map((l) => ({
              name: String(l.name),
              count: Number(l.stationcount) || 0,
            }))
        : [],
  };
}
