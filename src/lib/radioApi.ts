import type { FilterFacets, RadioStation } from '../types/radio';

export const KNOWN_MIRRORS = [
  'https://de1.api.radio-browser.info',
  'https://de2.api.radio-browser.info',
  'https://nl1.api.radio-browser.info',
  'https://at1.api.radio-browser.info',
];

const LS_MIRROR_KEY = 'ondapulse_last_mirror_v2';
const TIMEOUT_MS = 6000;
export const PAGE_LIMIT = 50;

function shuffle<T>(arr: T[]): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function initMirrorOrder(): string[] {
  try {
    const saved = localStorage.getItem(LS_MIRROR_KEY);
    if (saved && KNOWN_MIRRORS.includes(saved)) {
      return [saved, ...shuffle(KNOWN_MIRRORS.filter((m) => m !== saved))];
    }
  } catch {
    // Ignorar
  }
  return shuffle(KNOWN_MIRRORS);
}

const mirrorOrder = initMirrorOrder();
let activeMirrorIndex = 0;

export function isSafeHttpUrl(url?: string): boolean {
  try {
    const parsed = new URL(String(url || ''));
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

async function fetchMirrorJson<T>(
  pathAndQuery: string,
  externalSignal?: AbortSignal
): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new Error('Sin conexión a internet. Verifica tu red para explorar estaciones.');
  }

  let lastErr: unknown = null;

  for (let i = 0; i < mirrorOrder.length; i++) {
    const idx = (activeMirrorIndex + i) % mirrorOrder.length;
    const base = mirrorOrder[idx];
    const url = `${base}${pathAndQuery}`;

    const ctrl = new AbortController();
    const timeoutId = window.setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    const onAbort = () => ctrl.abort();

    if (externalSignal) {
      if (externalSignal.aborted) {
        window.clearTimeout(timeoutId);
        throw new DOMException('Cancelado', 'AbortError');
      }
      externalSignal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        headers: { Accept: 'application/json' },
      });
      window.clearTimeout(timeoutId);
      externalSignal?.removeEventListener('abort', onAbort);

      if (!res.ok) {
        lastErr = new Error(`HTTP ${res.status}`);
        continue;
      }

      const data = (await res.json()) as T;
      activeMirrorIndex = idx;
      try {
        localStorage.setItem(LS_MIRROR_KEY, base);
      } catch {
        // Ignorar
      }
      return data;
    } catch (err) {
      window.clearTimeout(timeoutId);
      externalSignal?.removeEventListener('abort', onAbort);
      if (externalSignal?.aborted) throw err;
      lastErr = err;
    }
  }

  throw new Error(
    lastErr instanceof DOMException && lastErr.name === 'AbortError'
      ? 'Los servidores de Radio Browser tardaron más de 6 segundos en responder.'
      : 'No se pudo conectar con Radio Browser. Intenta nuevamente.'
  );
}

export function normalizeStation(raw: Record<string, unknown>): RadioStation | null {
  const uuid = String(raw.stationuuid || '').trim();
  const resolved = String(raw.url_resolved || '').trim();
  if (!uuid || !isSafeHttpUrl(resolved)) return null;

  const isHls = Number(raw.hls) === 1 || resolved.toLowerCase().includes('.m3u8');

  return {
    stationuuid: uuid,
    name: String(raw.name || 'Estación sin nombre').trim(),
    url_resolved: resolved,
    homepage: isSafeHttpUrl(String(raw.homepage || '')) ? String(raw.homepage) : '',
    favicon: isSafeHttpUrl(String(raw.favicon || '')) ? String(raw.favicon) : '',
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

export function deduplicateByUuid(
  rawList: Array<Record<string, unknown>>,
  seenUuids = new Set<string>()
): RadioStation[] {
  const out: RadioStation[] = [];
  for (const item of rawList) {
    const clean = normalizeStation(item);
    if (!clean || seenUuids.has(clean.stationuuid)) continue;
    seenUuids.add(clean.stationuuid);
    out.push(clean);
  }
  return out;
}

export async function searchStations(
  params: {
    name?: string;
    countrycode?: string;
    tag?: string;
    language?: string;
    codec?: string;
    bitrateMin?: number;
    includeHttp?: boolean;
    order?: string;
    offset?: number;
    limit?: number;
  },
  signal?: AbortSignal
): Promise<RadioStation[]> {
  const {
    name = '',
    countrycode = '',
    tag = '',
    language = '',
    codec = '',
    bitrateMin = 0,
    includeHttp = false,
    order = 'clickcount',
    offset = 0,
    limit = PAGE_LIMIT,
  } = params;

  const safeOrder = ['clickcount', 'votes', 'bitrate', 'name', 'random'].includes(order)
    ? order
    : 'clickcount';

  const sp = new URLSearchParams();
  sp.set('hidebroken', 'true');
  sp.set('limit', String(Math.max(1, Math.min(PAGE_LIMIT, limit))));
  sp.set('offset', String(Math.max(0, offset)));
  sp.set('order', safeOrder);
  sp.set('reverse', safeOrder === 'name' ? 'false' : 'true');

  if (!includeHttp) sp.set('is_https', 'true');
  if (name.trim()) sp.set('name', name.trim());
  if (countrycode.trim()) sp.set('countrycode', countrycode.trim().toUpperCase());
  if (tag.trim()) sp.set('tag', tag.trim().toLowerCase());
  if (language.trim()) sp.set('language', language.trim().toLowerCase());
  if (codec.trim()) sp.set('codec', codec.trim().toUpperCase());
  if (bitrateMin > 0) sp.set('bitrateMin', String(bitrateMin));

  const raw = await fetchMirrorJson<Record<string, unknown>[]>(
    `/json/stations/search?${sp.toString()}`,
    signal
  );
  return deduplicateByUuid(Array.isArray(raw) ? raw : []);
}

export async function fetchFilterFacets(): Promise<FilterFacets> {
  const [countries, tags, languages] = await Promise.allSettled([
    fetchMirrorJson<Array<{ iso_3166_1?: string; name?: string; stationcount?: number }>>(
      '/json/countries?order=stationcount&reverse=true&hidebroken=true&limit=80'
    ),
    fetchMirrorJson<Array<{ name?: string; stationcount?: number }>>(
      '/json/tags?order=stationcount&reverse=true&hidebroken=true&limit=70'
    ),
    fetchMirrorJson<Array<{ name?: string; stationcount?: number }>>(
      '/json/languages?order=stationcount&reverse=true&hidebroken=true&limit=60'
    ),
  ]);

  return {
    countries:
      countries.status === 'fulfilled' && Array.isArray(countries.value)
        ? countries.value
            .filter((c) => c.iso_3166_1 && c.name && (c.stationcount || 0) > 10)
            .map((c) => ({
              code: c.iso_3166_1!.toUpperCase(),
              name: c.name!,
              count: c.stationcount || 0,
            }))
        : [],
    tags:
      tags.status === 'fulfilled' && Array.isArray(tags.value)
        ? tags.value
            .filter((t) => t.name && t.name.length <= 26 && (t.stationcount || 0) > 25)
            .map((t) => ({ name: t.name!, count: t.stationcount || 0 }))
        : [],
    languages:
      languages.status === 'fulfilled' && Array.isArray(languages.value)
        ? languages.value
            .filter((l) => l.name && l.name.length <= 26 && (l.stationcount || 0) > 25)
            .map((l) => ({ name: l.name!, count: l.stationcount || 0 }))
        : [],
  };
}

/**
 * Registra el clic con POST /json/url/{stationuuid} en segundo plano.
 */
export function registerStationClick(station: RadioStation): void {
  if (!station?.stationuuid) return;
  const base = mirrorOrder[activeMirrorIndex] || KNOWN_MIRRORS[0];
  fetch(`${base}/json/url/${encodeURIComponent(station.stationuuid)}`, {
    method: 'POST',
  }).catch(() => {});
}

export function formatStationMeta(station: RadioStation): string {
  const parts: string[] = [];
  if (station.country) parts.push(station.country);
  if (station.language) {
    const lang = station.language.split(',')[0].trim();
    if (lang) parts.push(lang.charAt(0).toUpperCase() + lang.slice(1));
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
    parts.push(
      station.votes >= 1000
        ? `${(station.votes / 1000).toFixed(1)}k votos`
        : `${station.votes} votos`
    );
  }
  return parts.join(' · ');
}
