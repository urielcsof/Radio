/**
 * OndaPulse v2 — Capa de Almacenamiento Local (exclusiva del Service Worker)
 *
 * ÚNICAMENTE background.js importa y ejecuta este módulo.
 * Todo persiste en chrome.storage.local: sin servidor, sin base de datos, sin cuentas.
 * Identificador único de estaciones: stationuuid.
 */

export const MAX_RECENTS = 30;
export const MAX_FAVORITES = 500;
export const MAX_IMPORT_BYTES = 2 * 1024 * 1024; // 2 MB máximo para importar JSON

export const STORAGE_DEFAULTS = {
  favorites: [],
  recents: [],
  lastStation: null,
  volume: 0.8,
  muted: false,
  lastMirror: '',
  preferences: {
    includeHttp: false,
    visualizerStyle: 'bars', // 'bars' | 'curve'
    activeTab: 'discover', // 'discover' | 'mexico' | 'favorites' | 'recents'
  },
};

export function isSafeHttpUrl(url) {
  try {
    const parsed = new URL(String(url || ''));
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Crea una instantánea limpia y compacta de la estación para abrir Favoritos/Recientes sin red.
 */
export function sanitizeStationSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const resolved = String(raw.url_resolved || '').trim();
  const uuid = String(raw.stationuuid || '').trim();
  if (!uuid || !isSafeHttpUrl(resolved)) return null;

  return {
    stationuuid: uuid.slice(0, 80),
    name: String(raw.name || 'Estación sin nombre').trim().slice(0, 140),
    url_resolved: resolved,
    homepage: isSafeHttpUrl(raw.homepage) ? String(raw.homepage) : '',
    favicon: isSafeHttpUrl(raw.favicon) ? String(raw.favicon) : '',
    tags: String(raw.tags || '').slice(0, 180),
    country: String(raw.country || '').trim().slice(0, 64),
    countrycode: String(raw.countrycode || '').trim().toUpperCase().slice(0, 4),
    language: String(raw.language || '').trim().slice(0, 64),
    codec: String(raw.codec || '').trim().toUpperCase().slice(0, 16),
    bitrate: Number(raw.bitrate) || 0,
    votes: Number(raw.votes) || 0,
    clickcount: Number(raw.clickcount) || 0,
    hls: Number(raw.hls) === 1 ? 1 : 0,
    isHttps: resolved.toLowerCase().startsWith('https://'),
    savedAt: Number(raw.savedAt) || Date.now(),
  };
}

/**
 * Carga todo el estado guardado en chrome.storage.local con tolerancia a fallos.
 */
export async function readAllStorage() {
  try {
    const data = await chrome.storage.local.get(STORAGE_DEFAULTS);
    const prefs =
      data.preferences && typeof data.preferences === 'object'
        ? data.preferences
        : STORAGE_DEFAULTS.preferences;

    return {
      favorites: Array.isArray(data.favorites) ? data.favorites : [],
      recents: Array.isArray(data.recents) ? data.recents : [],
      lastStation: sanitizeStationSnapshot(data.lastStation),
      volume:
        typeof data.volume === 'number'
          ? Math.max(0, Math.min(1, data.volume))
          : STORAGE_DEFAULTS.volume,
      muted: Boolean(data.muted),
      lastMirror: typeof data.lastMirror === 'string' ? data.lastMirror : '',
      preferences: {
        includeHttp: Boolean(prefs.includeHttp),
        visualizerStyle: prefs.visualizerStyle === 'curve' ? 'curve' : 'bars',
        activeTab: ['discover', 'mexico', 'favorites', 'recents'].includes(prefs.activeTab)
          ? prefs.activeTab
          : 'discover',
      },
    };
  } catch (err) {
    console.error('[OndaPulse Storage] Error al leer chrome.storage.local:', err);
    return {
      ...STORAGE_DEFAULTS,
      preferences: { ...STORAGE_DEFAULTS.preferences },
      storageError: 'No se pudo leer el almacenamiento local del navegador.',
    };
  }
}

/**
 * Persiste cambios en chrome.storage.local manejando cuota llena sin romper la extensión.
 */
export async function writeStoragePatch(patch) {
  try {
    await chrome.storage.local.set(patch);
    return { ok: true };
  } catch (err) {
    const msg = String(err?.message || err || '');
    if (msg.toLowerCase().includes('quota')) {
      try {
        // Liberar espacio borrando historial de recientes antes de reintentar
        await chrome.storage.local.set({ recents: [], ...patch });
        return {
          ok: true,
          warning:
            'Almacenamiento casi lleno: se vació el historial reciente para conservar tus cambios.',
        };
      } catch {
        return {
          ok: false,
          error:
            'Almacenamiento local lleno. Exporta y elimina algunos favoritos para liberar espacio.',
        };
      }
    }
    return {
      ok: false,
      error: 'Error al guardar en chrome.storage.local.',
    };
  }
}

/**
 * Valida estrictamente un archivo JSON de respaldo antes de fusionar favoritos.
 * Nunca modifica ni corrompe los favoritos existentes si el JSON viene mal formado.
 */
export function validateAndMergeFavoritesJson(jsonText, currentFavorites) {
  if (typeof jsonText !== 'string') {
    throw new Error('Contenido de respaldo inválido.');
  }
  const byteSize = new TextEncoder().encode(jsonText).length;
  if (byteSize > MAX_IMPORT_BYTES) {
    throw new Error('El archivo supera el límite permitido de 2 MB.');
  }

  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error('El archivo no es un JSON válido. Tus favoritos actuales no se modificaron.');
  }

  const candidateList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray(parsed.favorites)
    ? parsed.favorites
    : null;

  if (!candidateList) {
    throw new Error(
      'Estructura JSON no reconocida. Se esperaba una lista de favoritos exportada por OndaPulse.'
    );
  }

  const seenUuids = new Set(currentFavorites.map((f) => f.stationuuid));
  const validImported = [];
  let rejectedCount = 0;

  for (const item of candidateList) {
    const clean = sanitizeStationSnapshot(item);
    if (!clean) {
      rejectedCount += 1;
      continue;
    }
    if (seenUuids.has(clean.stationuuid)) {
      continue;
    }
    seenUuids.add(clean.stationuuid);
    validImported.push(clean);
  }

  if (candidateList.length > 0 && validImported.length === 0 && rejectedCount === candidateList.length) {
    throw new Error(
      'Ninguna entrada del archivo cumple los campos mínimos (stationuuid, name y url_resolved válida).'
    );
  }

  const merged = [...validImported, ...currentFavorites].slice(0, MAX_FAVORITES);
  return {
    favorites: merged,
    addedCount: validImported.length,
    rejectedCount,
  };
}
