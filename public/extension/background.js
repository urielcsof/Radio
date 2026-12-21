/**
 * OndaPulse v2 — Service Worker (Manifest V3)
 *
 * ÚNICA fuente de verdad del estado y ÚNICO contexto que accede a chrome.storage.local.
 * Coordina:
 * - Puertos persistentes chrome.runtime.connect con el popup
 * - Ciclo de vida del documento offscreen (creación segura ante condiciones de carrera
 *   y recreación automática tras el cierre de ~30 s de Chrome al pausar)
 * - Reconstrucción de estado al despertar el SW consultando storage + offscreen real
 * - Persistencia de favoritos, recientes (máx. 30), preferencias y último espejo de API
 */

import {
  MAX_FAVORITES,
  MAX_RECENTS,
  readAllStorage,
  sanitizeStationSnapshot,
  validateAndMergeFavoritesJson,
  writeStoragePatch,
} from './js/storage.js';

const OFFSCREEN_URL = 'offscreen.html';
const KNOWN_MIRRORS = [
  'https://de1.api.radio-browser.info',
  'https://de2.api.radio-browser.info',
  'https://fi1.api.radio-browser.info',
  'https://at1.api.radio-browser.info',
];

let hydrated = false;
let hydratingPromise = null;
let creatingOffscreenPromise = null;

/** Puertos activos del popup conectados por chrome.runtime.connect({ name: 'popup' }) */
const popupPorts = new Set();

/** Estado maestro en memoria (siempre reconstruible tras dormir el SW) */
const store = {
  status: 'idle', // idle | loading | retrying | playing | paused | error
  station: null,
  volume: 0.8,
  muted: false,
  retryAttempt: 0,
  maxRetries: 3,
  errorKind: '', // '' | 'network' | 'unsupported' | 'https_blocked'
  errorMessage: '',
  spectrumMode: 'organic', // 'real' | 'organic'
  favorites: [],
  recents: [],
  lastMirror: '',
  preferences: {
    includeHttp: false,
    visualizerStyle: 'bars',
    activeTab: 'discover',
  },
  playlist: [],
};

/**
 * Reconstruye el estado desde chrome.storage.local cuando el SW despierta.
 */
async function ensureHydrated() {
  if (hydrated) return;
  if (hydratingPromise) {
    await hydratingPromise;
    return;
  }

  hydratingPromise = (async () => {
    const saved = await readAllStorage();
    store.favorites = saved.favorites;
    store.recents = saved.recents;
    store.volume = saved.volume;
    store.muted = saved.muted;
    store.lastMirror = saved.lastMirror;
    store.preferences = saved.preferences;
    if (!store.station && saved.lastStation) {
      store.station = saved.lastStation;
    }
    hydrated = true;
  })();

  try {
    await hydratingPromise;
  } finally {
    hydratingPromise = null;
  }
}

/**
 * Verifica si el documento offscreen existe actualmente.
 */
async function hasOffscreenDocument() {
  const fullUrl = chrome.runtime.getURL(OFFSCREEN_URL);
  if (typeof chrome.runtime.getContexts === 'function') {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [fullUrl],
    });
    return contexts.length > 0;
  }
  if (self.clients && typeof self.clients.matchAll === 'function') {
    const clients = await self.clients.matchAll();
    return clients.some((c) => c.url === fullUrl);
  }
  return false;
}

/**
 * Crea el documento offscreen evitando la condición de carrera de crearlo dos veces.
 */
async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;

  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise;
    return;
  }

  creatingOffscreenPromise = (async () => {
    // Doble comprobación justo antes de crear
    if (await hasOffscreenDocument()) return;
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: [chrome.offscreen.Reason.AUDIO_PLAYBACK],
      justification:
        'Mantener la reproducción continua de radio por internet, Media Session y análisis de espectro al cerrar el popup.',
    });
  })();

  try {
    await creatingOffscreenPromise;
  } finally {
    creatingOffscreenPromise = null;
  }
}

/**
 * Sincroniza el estado real desde el offscreen si sigue vivo (p. ej. tras dormir el SW).
 */
async function syncWithLiveOffscreen() {
  if (!(await hasOffscreenDocument())) {
    // Si el offscreen ya fue cerrado por Chrome tras ~30 s de pausa, asegurar estado coherente
    if (store.status === 'playing' || store.status === 'loading' || store.status === 'retrying') {
      store.status = 'idle';
      updateActionBadge('idle');
    }
    return;
  }

  try {
    const res = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'GET_OFFSCREEN_STATE',
    });
    if (res?.ok && res.state) {
      applyOffscreenSnapshot(res.state);
    }
  } catch {
    // Offscreen cerrándose; se recreará en el siguiente play
  }
}

function applyOffscreenSnapshot(offState) {
  store.status = offState.status || 'idle';
  if (offState.station) store.station = offState.station;
  if (typeof offState.volume === 'number') store.volume = offState.volume;
  if (typeof offState.muted === 'boolean') store.muted = offState.muted;
  store.retryAttempt = Number(offState.retryAttempt) || 0;
  store.errorKind = offState.errorKind || '';
  store.errorMessage = offState.errorMessage || '';
  store.spectrumMode = offState.spectrumMode === 'real' ? 'real' : 'organic';
  updateActionBadge(store.status);
}

function getPublicState() {
  return {
    status: store.status,
    station: store.station,
    volume: store.volume,
    muted: store.muted,
    retryAttempt: store.retryAttempt,
    maxRetries: store.maxRetries,
    errorKind: store.errorKind,
    errorMessage: store.errorMessage,
    spectrumMode: store.spectrumMode,
    favorites: store.favorites,
    recents: store.recents,
    lastMirror: store.lastMirror,
    preferences: store.preferences,
  };
}

function broadcastStateToPopups() {
  const payload = getPublicState();
  for (const port of popupPorts) {
    try {
      port.postMessage({ type: 'STATE_SYNC', payload });
    } catch {
      popupPorts.delete(port);
    }
  }
}

function broadcastSpectrumToPopups(payload) {
  if (popupPorts.size === 0) return;
  for (const port of popupPorts) {
    try {
      port.postMessage({ type: 'SPECTRUM_FRAME', payload });
    } catch {
      popupPorts.delete(port);
    }
  }
}

function updateActionBadge(status) {
  try {
    if (status === 'playing') {
      chrome.action.setBadgeText({ text: '▶' });
      chrome.action.setBadgeBackgroundColor({ color: '#0891B2' });
      chrome.action.setBadgeTextColor?.({ color: '#FFFFFF' });
    } else if (status === 'loading' || status === 'retrying') {
      chrome.action.setBadgeText({ text: '…' });
      chrome.action.setBadgeBackgroundColor({ color: '#7C3AED' });
      chrome.action.setBadgeTextColor?.({ color: '#FFFFFF' });
    } else if (status === 'error') {
      chrome.action.setBadgeText({ text: '!' });
      chrome.action.setBadgeBackgroundColor({ color: '#DC2626' });
      chrome.action.setBadgeTextColor?.({ color: '#FFFFFF' });
    } else {
      chrome.action.setBadgeText({ text: '' });
    }
  } catch {
    // Ignorar
  }
}

/**
 * Registra el clic de reproducción con POST /json/url/{stationuuid} en segundo plano.
 * Etiqueta oficial de uso de Radio Browser; jamás bloquea ni interrumpe el audio.
 */
function registerRadioBrowserClick(station) {
  if (!station || !station.stationuuid) return;
  const mirror =
    store.lastMirror && KNOWN_MIRRORS.includes(store.lastMirror)
      ? store.lastMirror
      : KNOWN_MIRRORS[0];

  fetch(`${mirror}/json/url/${encodeURIComponent(station.stationuuid)}`, {
    method: 'POST',
  }).catch(() => {});
}

/**
 * Registra la estación en recientes (máximo 30, deduplicado por stationuuid) y lastStation.
 */
async function recordPlayingStation(station) {
  const clean = sanitizeStationSnapshot(station);
  if (!clean) return;

  store.recents = [
    { ...clean, savedAt: Date.now() },
    ...store.recents.filter((item) => item.stationuuid !== clean.stationuuid),
  ].slice(0, MAX_RECENTS);

  await writeStoragePatch({
    lastStation: clean,
    recents: store.recents,
  });
}

async function sendToOffscreen(type, payload = {}) {
  await ensureOffscreenDocument();
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      return await chrome.runtime.sendMessage({
        target: 'offscreen',
        type,
        payload,
      });
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || '');
      if (
        msg.includes('Receiving end does not exist') ||
        msg.includes('Could not establish connection')
      ) {
        await new Promise((r) => setTimeout(r, 70 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error('El motor de audio offscreen no respondió.');
}

async function syncSpectrumSubscription() {
  if (!(await hasOffscreenDocument())) return;
  chrome.runtime
    .sendMessage({
      target: 'offscreen',
      type: 'SET_SPECTRUM_SUBSCRIBED',
      payload: { active: popupPorts.size > 0 },
    })
    .catch(() => {});
}

/**
 * Navegación de lista (siguiente / anterior) gestionada desde el SW para que
 * funcione tanto desde el popup como desde las teclas multimedia (Media Session).
 */
async function stepPlaylist(delta) {
  const list = store.playlist.length > 0 ? store.playlist : store.favorites;
  if (list.length === 0) return;

  const currentId = store.station?.stationuuid || '';
  const idx = list.findIndex((s) => s.stationuuid === currentId);
  const nextIdx = idx === -1 ? 0 : (idx + delta + list.length) % list.length;
  await playStationInternal(list[nextIdx], list);
}

async function playStationInternal(rawStation, optionalPlaylist) {
  const station = sanitizeStationSnapshot(rawStation);
  if (!station) {
    throw new Error('Estación inválida o sin URL de reproducción.');
  }

  if (Array.isArray(optionalPlaylist) && optionalPlaylist.length > 0) {
    store.playlist = optionalPlaylist.slice(0, 200);
  }

  store.station = station;
  await writeStoragePatch({ lastStation: station });

  registerRadioBrowserClick(station);

  const res = await sendToOffscreen('PLAY_STATION', {
    station,
    volume: store.volume,
    muted: store.muted,
    spectrumSubscribed: popupPorts.size > 0,
  });

  if (res?.state) {
    applyOffscreenSnapshot(res.state);
  }
  broadcastStateToPopups();
}

/**
 * Radio aleatoria: consulta order=random en Radio Browser o usa la lista visible si no hay red.
 */
async function playRandomStation() {
  const mirror =
    store.lastMirror && KNOWN_MIRRORS.includes(store.lastMirror)
      ? store.lastMirror
      : KNOWN_MIRRORS[Math.floor(Math.random() * KNOWN_MIRRORS.length)];

  try {
    const params = new URLSearchParams({
      order: 'random',
      hidebroken: 'true',
      limit: '15',
    });
    if (!store.preferences.includeHttp) {
      params.set('is_https', 'true');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const response = await fetch(`${mirror}/json/stations/search?${params.toString()}`, {
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (response.ok) {
      const list = await response.json();
      const candidate = (Array.isArray(list) ? list : [])
        .map(sanitizeStationSnapshot)
        .find((s) => s && s.hls !== 1 && s.stationuuid !== store.station?.stationuuid);
      if (candidate) {
        await playStationInternal(candidate);
        return;
      }
    }
  } catch {
    // Fallback a lista local cargada
  }

  const pool = store.playlist.length > 0 ? store.playlist : store.favorites;
  const playable = pool.filter(
    (s) => s.hls !== 1 && s.stationuuid !== store.station?.stationuuid
  );
  const pickList = playable.length > 0 ? playable : pool;
  if (pickList.length > 0) {
    const picked = pickList[Math.floor(Math.random() * pickList.length)];
    await playStationInternal(picked);
  }
}

/**
 * Procesa comandos provenientes del popup a través del puerto persistente.
 */
async function handlePopupCommand(msg, port) {
  await ensureHydrated();
  const { type, payload = {}, requestId } = msg;

  const reply = (ok, data = null, error = '') => {
    if (!requestId) return;
    try {
      port.postMessage({ type: 'COMMAND_REPLY', requestId, ok, data, error });
    } catch {
      // Puerto cerrado
    }
  };

  try {
    switch (type) {
      case 'GET_INIT_STATE': {
        await syncWithLiveOffscreen();
        await syncSpectrumSubscription();
        reply(true, getPublicState());
        broadcastStateToPopups();
        return;
      }

      case 'PLAY_STATION': {
        await playStationInternal(payload.station, payload.playlist);
        reply(true, getPublicState());
        return;
      }

      case 'TOGGLE_PLAY': {
        if (
          store.status === 'playing' ||
          store.status === 'loading' ||
          store.status === 'retrying'
        ) {
          if (await hasOffscreenDocument()) {
            const res = await sendToOffscreen('PAUSE');
            if (res?.state) applyOffscreenSnapshot(res.state);
          } else {
            store.status = 'paused';
            updateActionBadge('paused');
          }
          broadcastStateToPopups();
        } else {
          const target = store.station || payload.fallbackStation;
          if (target) {
            await playStationInternal(target, payload.playlist);
          }
        }
        reply(true, getPublicState());
        return;
      }

      case 'STOP': {
        if (await hasOffscreenDocument()) {
          const res = await sendToOffscreen('STOP');
          if (res?.state) applyOffscreenSnapshot(res.state);
        } else {
          store.status = 'idle';
          store.errorKind = '';
          store.errorMessage = '';
          updateActionBadge('idle');
        }
        broadcastStateToPopups();
        reply(true, getPublicState());
        return;
      }

      case 'SET_VOLUME': {
        const vol = Math.max(0, Math.min(1, Number(payload.volume ?? 0.8)));
        store.volume = vol;
        if (vol > 0 && store.muted) store.muted = false;
        await writeStoragePatch({ volume: store.volume, muted: store.muted });
        if (await hasOffscreenDocument()) {
          await chrome.runtime
            .sendMessage({
              target: 'offscreen',
              type: 'SET_VOLUME',
              payload: { volume: store.volume, muted: store.muted },
            })
            .catch(() => {});
        }
        broadcastStateToPopups();
        reply(true, getPublicState());
        return;
      }

      case 'TOGGLE_MUTE': {
        store.muted =
          typeof payload.muted === 'boolean' ? payload.muted : !store.muted;
        await writeStoragePatch({ muted: store.muted });
        if (await hasOffscreenDocument()) {
          await chrome.runtime
            .sendMessage({
              target: 'offscreen',
              type: 'SET_VOLUME',
              payload: { volume: store.volume, muted: store.muted },
            })
            .catch(() => {});
        }
        broadcastStateToPopups();
        reply(true, getPublicState());
        return;
      }

      case 'SET_PLAYLIST': {
        if (Array.isArray(payload.playlist)) {
          store.playlist = payload.playlist
            .map(sanitizeStationSnapshot)
            .filter(Boolean)
            .slice(0, 200);
        }
        reply(true, { count: store.playlist.length });
        return;
      }

      case 'NEXT_STATION':
        await stepPlaylist(1);
        reply(true, getPublicState());
        return;

      case 'PREV_STATION':
        await stepPlaylist(-1);
        reply(true, getPublicState());
        return;

      case 'SHUFFLE_STATION':
        await playRandomStation();
        reply(true, getPublicState());
        return;

      case 'TOGGLE_FAVORITE': {
        const clean = sanitizeStationSnapshot(payload.station);
        if (!clean) throw new Error('Estación inválida para favoritos.');

        const exists = store.favorites.some((f) => f.stationuuid === clean.stationuuid);
        const nextFavs = exists
          ? store.favorites.filter((f) => f.stationuuid !== clean.stationuuid)
          : [{ ...clean, savedAt: Date.now() }, ...store.favorites].slice(0, MAX_FAVORITES);

        const res = await writeStoragePatch({ favorites: nextFavs });
        if (!res.ok) throw new Error(res.error);

        store.favorites = nextFavs;
        broadcastStateToPopups();
        reply(true, { added: !exists, warning: res.warning || '' });
        return;
      }

      case 'IMPORT_FAVORITES_JSON': {
        const { favorites, addedCount, rejectedCount } = validateAndMergeFavoritesJson(
          payload.jsonText,
          store.favorites
        );
        const res = await writeStoragePatch({ favorites });
        if (!res.ok) throw new Error(res.error);

        store.favorites = favorites;
        broadcastStateToPopups();
        reply(true, {
          addedCount,
          rejectedCount,
          totalCount: favorites.length,
          warning: res.warning || '',
        });
        return;
      }

      case 'CLEAR_RECENTS': {
        const res = await writeStoragePatch({ recents: [] });
        if (!res.ok) throw new Error(res.error);
        store.recents = [];
        broadcastStateToPopups();
        reply(true, {});
        return;
      }

      case 'UPDATE_PREFERENCES': {
        store.preferences = {
          ...store.preferences,
          ...(typeof payload.includeHttp === 'boolean'
            ? { includeHttp: payload.includeHttp }
            : {}),
          ...(payload.visualizerStyle === 'bars' || payload.visualizerStyle === 'curve'
            ? { visualizerStyle: payload.visualizerStyle }
            : {}),
          ...(['discover', 'mexico', 'favorites', 'recents'].includes(payload.activeTab)
            ? { activeTab: payload.activeTab }
            : {}),
        };
        await writeStoragePatch({ preferences: store.preferences });
        broadcastStateToPopups();
        reply(true, store.preferences);
        return;
      }

      case 'SAVE_WORKING_MIRROR': {
        if (typeof payload.mirror === 'string' && KNOWN_MIRRORS.includes(payload.mirror)) {
          if (store.lastMirror !== payload.mirror) {
            store.lastMirror = payload.mirror;
            await writeStoragePatch({ lastMirror: payload.mirror });
          }
        }
        reply(true, { lastMirror: store.lastMirror });
        return;
      }

      default:
        reply(false, null, `Comando no reconocido: ${type}`);
    }
  } catch (err) {
    reply(false, null, err?.message || 'Error interno en el coordinador.');
  }
}

/**
 * Puertos de larga duración abiertos por el popup (chrome.runtime.connect).
 */
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'popup') return;

  popupPorts.add(port);

  // Al conectar el popup, sincronizar estado real (storage + offscreen) y activar envío de espectro
  (async () => {
    await ensureHydrated();
    await syncWithLiveOffscreen();
    await syncSpectrumSubscription();
    try {
      port.postMessage({ type: 'STATE_SYNC', payload: getPublicState() });
    } catch {
      popupPorts.delete(port);
    }
  })();

  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== 'object') return;
    handlePopupCommand(msg, port);
  });

  port.onDisconnect.addListener(() => {
    popupPorts.delete(port);
    // Si ya no queda ningún popup abierto, detener envío de bandas desde el offscreen
    syncSpectrumSubscription();
  });
});

/**
 * Mensajes internos desde el documento offscreen hacia el Service Worker.
 */
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.source !== 'offscreen') return false;

  if (message.type === 'SPECTRUM_FRAME') {
    broadcastSpectrumToPopups(message.payload);
    return false;
  }

  if (message.type === 'OFFSCREEN_STATE_UPDATE') {
    (async () => {
      await ensureHydrated();
      const prevStatus = store.status;
      const prevUuid = store.station?.stationuuid;
      applyOffscreenSnapshot(message.payload);

      if (
        store.status === 'playing' &&
        store.station &&
        (prevStatus !== 'playing' || prevUuid !== store.station.stationuuid)
      ) {
        await recordPlayingStation(store.station);
      }
      broadcastStateToPopups();
    })();
    return false;
  }

  if (message.type === 'MEDIA_SESSION_ACTION') {
    (async () => {
      await ensureHydrated();
      const action = message.payload?.action;
      if (action === 'play' && store.station) {
        await playStationInternal(store.station);
      } else if (action === 'pause') {
        if (await hasOffscreenDocument()) {
          const res = await sendToOffscreen('PAUSE');
          if (res?.state) applyOffscreenSnapshot(res.state);
          broadcastStateToPopups();
        }
      } else if (action === 'stop') {
        if (await hasOffscreenDocument()) {
          const res = await sendToOffscreen('STOP');
          if (res?.state) applyOffscreenSnapshot(res.state);
          broadcastStateToPopups();
        }
      } else if (action === 'nexttrack') {
        await stepPlaylist(1);
      } else if (action === 'previoustrack') {
        await stepPlaylist(-1);
      }
      sendResponse?.({ ok: true });
    })();
    return true;
  }

  return false;
});

chrome.runtime.onInstalled.addListener(() => {
  updateActionBadge('idle');
});

ensureHydrated();
