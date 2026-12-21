/**
 * OndaPulse v2 — Documento Offscreen (Audio, Web Audio API y Media Session)
 *
 * Reglas estrictas de este contexto:
 * - Solo utiliza chrome.runtime (sin chrome.storage ni otras APIs de extensión).
 * - Nunca sacrifica que el audio suene por mostrar el visualizador:
 *   1) El elemento #audio-direct jamás pasa por createMediaElementSource ni usa crossOrigin.
 *   2) La ruta analizada crea un elemento <audio> SEPARADO con crossOrigin='anonymous'
 *      asignado ANTES de establecer src. Si falla por CORS o el AnalyserNode lee ceros
 *      sostenidos mientras reproduce, descarta ese elemento, pasa a #audio-direct con el
 *      mismo volumen/silencio y marca el stationuuid como "sin análisis" para esta sesión.
 * - HLS (.m3u8): detecta station.hls===1 o .m3u8; si canPlayType no lo soporta nativamente,
 *   reporta formato no soportado sin fallar en silencio.
 * - HTTP sin TLS: si un stream http:// falla, informa explícitamente bloqueo HTTPS de Chrome.
 * - Envía como máximo 30 frames/s de 32 bandas promediadas SOLO mientras el popup está conectado.
 */

const audioDirect = document.getElementById('audio-direct');

const MAX_RETRIES = 3;
const RETRY_DELAYS_MS = [1500, 3000, 5000];
const BAND_COUNT = 32;
const SPECTRUM_INTERVAL_MS = 34; // <= 30 mensajes por segundo

/** Estaciones que fallaron CORS o entregaron ceros en Web Audio durante esta sesión */
const noAnalysisUuids = new Set();

let audioCtx = null;
let analyserNode = null;
let freqData = null;

/** Elemento <audio> separado para análisis Web Audio (se descarta si falla CORS) */
let analyzedAudio = null;
let analyzedSourceNode = null;

let activeRoute = 'direct'; // 'direct' | 'analyzed'
let activeAudioEl = audioDirect;

let playSessionId = 0;
let retryTimer = null;
let watchdogTimer = null;
let spectrumTimer = null;
let spectrumSubscribed = false;
let silentTicks = 0;

const state = {
  status: 'idle', // idle | loading | retrying | playing | paused | error
  station: null,
  volume: 0.8,
  muted: false,
  retryAttempt: 0,
  maxRetries: MAX_RETRIES,
  errorKind: '', // '' | 'network' | 'unsupported' | 'https_blocked'
  errorMessage: '',
  spectrumMode: 'organic', // 'real' | 'organic'
};

function isHlsStation(station) {
  const url = String(station?.url_resolved || '').toLowerCase();
  return Number(station?.hls) === 1 || url.includes('.m3u8');
}

function browserSupportsNativeHls() {
  return Boolean(
    audioDirect.canPlayType('application/vnd.apple.mpegurl') ||
      audioDirect.canPlayType('application/x-mpegURL')
  );
}

function isPlainHttpStream(station) {
  return String(station?.url_resolved || '').trim().toLowerCase().startsWith('http://');
}

function clearTimers() {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (watchdogTimer) {
    clearTimeout(watchdogTimer);
    watchdogTimer = null;
  }
}

function ensureAudioContext() {
  if (!audioCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return false;
    audioCtx = new Ctx();
    analyserNode = audioCtx.createAnalyser();
    analyserNode.fftSize = 256;
    analyserNode.smoothingTimeConstant = 0.78;
    analyserNode.minDecibels = -86;
    analyserNode.maxDecibels = -18;
    analyserNode.connect(audioCtx.destination);
    freqData = new Uint8Array(analyserNode.frequencyBinCount);
  }
  if (audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  return Boolean(analyserNode);
}

/**
 * Descarta completamente el elemento <audio> analizado y su nodo de fuente Web Audio.
 */
function discardAnalyzedElement() {
  if (analyzedSourceNode) {
    try {
      analyzedSourceNode.disconnect();
    } catch {
      // Ignorar
    }
    analyzedSourceNode = null;
  }
  if (analyzedAudio) {
    try {
      analyzedAudio.onplaying = null;
      analyzedAudio.onwaiting = null;
      analyzedAudio.onerror = null;
      analyzedAudio.onstalled = null;
      analyzedAudio.pause();
      analyzedAudio.removeAttribute('src');
      analyzedAudio.load();
    } catch {
      // Ignorar
    }
    analyzedAudio = null;
  }
}

function resetDirectElement() {
  try {
    audioDirect.onplaying = null;
    audioDirect.onwaiting = null;
    audioDirect.onerror = null;
    audioDirect.onstalled = null;
    audioDirect.pause();
    audioDirect.removeAttribute('src');
    audioDirect.load();
  } catch {
    // Ignorar
  }
}

function applyVolumeToActive() {
  const effective = state.muted ? 0 : state.volume;
  audioDirect.volume = effective;
  audioDirect.muted = state.muted;
  if (analyzedAudio) {
    analyzedAudio.volume = effective;
    analyzedAudio.muted = state.muted;
  }
}

function emitState() {
  chrome.runtime
    .sendMessage({
      source: 'offscreen',
      type: 'OFFSCREEN_STATE_UPDATE',
      payload: { ...state },
    })
    .catch(() => {});
}

/**
 * Configura Media Session API en el offscreen (donde suena el audio).
 * Todos los handlers delegan al Service Worker para preservar una única fuente de verdad.
 */
function updateMediaSession() {
  if (!('mediaSession' in navigator) || !state.station) return;

  const s = state.station;
  const artistParts = [s.country, s.tags ? s.tags.split(',')[0].trim() : '']
    .filter(Boolean)
    .join(' · ');

  const artwork = [];
  if (s.favicon && /^https?:\/\//i.test(s.favicon)) {
    artwork.push({ src: s.favicon, sizes: '128x128', type: 'image/png' });
  }
  artwork.push({
    src: chrome.runtime.getURL('icons/icon-128.png'),
    sizes: '128x128',
    type: 'image/png',
  });

  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: s.name || 'Radio en vivo',
      artist: artistParts || 'Radio por internet',
      album: 'OndaPulse',
      artwork,
    });

    navigator.mediaSession.playbackState =
      state.status === 'playing'
        ? 'playing'
        : state.status === 'paused'
        ? 'paused'
        : 'none';
  } catch {
    // Ignorar restricciones de artwork
  }
}

function bindMediaSessionActions() {
  if (!('mediaSession' in navigator)) return;

  const forward = (action) => {
    chrome.runtime
      .sendMessage({
        source: 'offscreen',
        type: 'MEDIA_SESSION_ACTION',
        payload: { action },
      })
      .catch(() => {});
  };

  for (const action of ['play', 'pause', 'stop', 'previoustrack', 'nexttrack']) {
    try {
      navigator.mediaSession.setActionHandler(action, () => forward(action));
    } catch {
      // Acción no soportada
    }
  }
}

bindMediaSessionActions();

/**
 * Inicia la reproducción de una estación usando url_resolved.
 *
 * Punto de extensión documentado para HLS futuro:
 * Si en una versión posterior se incluye lib/hls.min.js local en offscreen.html,
 * reemplaza el bloque `if (isHlsStation(station) && !browserSupportsNativeHls())`
 * instanciando `new Hls({ enableWorker: false })` y vinculándolo al elemento de audio.
 */
function startPlayback(station, { resetRetries = true, forceDirect = false } = {}) {
  if (!station || !station.url_resolved) return;

  playSessionId += 1;
  const session = playSessionId;

  clearTimers();
  stopSpectrumLoop();
  discardAnalyzedElement();
  resetDirectElement();

  state.station = station;
  if (resetRetries) state.retryAttempt = 0;
  state.errorKind = '';
  state.errorMessage = '';

  // 1) Comprobar soporte HLS sin hls.js externo
  if (isHlsStation(station) && !browserSupportsNativeHls()) {
    state.status = 'error';
    state.errorKind = 'unsupported';
    state.errorMessage = 'Formato HLS (.m3u8) no soportado en esta versión.';
    state.spectrumMode = 'organic';
    updateMediaSession();
    emitState();
    return;
  }

  state.status = state.retryAttempt > 0 ? 'retrying' : 'loading';
  silentTicks = 0;

  // Decidir si intentar elemento analizado separado o ir directo al audio seguro
  const skipAnalysis =
    forceDirect ||
    noAnalysisUuids.has(station.stationuuid) ||
    !ensureAudioContext();

  if (skipAnalysis) {
    startDirectRoute(station, session);
  } else {
    startAnalyzedRoute(station, session);
  }

  // Watchdog de conexión (13 s) para streams que nunca responden
  watchdogTimer = setTimeout(() => {
    if (session !== playSessionId) return;
    if (state.status === 'loading' || state.status === 'retrying') {
      if (activeRoute === 'analyzed') {
        fallbackToDirectRoute(session, station);
      } else {
        handleDirectFailure(session, station, 'Tiempo de espera agotado al conectar.');
      }
    }
  }, 13000);
}

/**
 * Ruta analizada: elemento <audio> SEPARADO con crossOrigin='anonymous' asignado ANTES del src.
 */
function startAnalyzedRoute(station, session) {
  activeRoute = 'analyzed';
  state.spectrumMode = 'real';

  const el = document.createElement('audio');
  el.preload = 'none';
  el.crossOrigin = 'anonymous'; // Obligatorio ANTES de asignar src
  analyzedAudio = el;
  activeAudioEl = el;

  try {
    analyzedSourceNode = audioCtx.createMediaElementSource(el);
    analyzedSourceNode.connect(analyserNode);
  } catch {
    noAnalysisUuids.add(station.stationuuid);
    discardAnalyzedElement();
    startDirectRoute(station, session);
    return;
  }

  applyVolumeToActive();
  updateMediaSession();
  emitState();

  el.onplaying = () => {
    if (session !== playSessionId || activeRoute !== 'analyzed') return;
    clearTimers();
    state.status = 'playing';
    state.retryAttempt = 0;
    state.errorKind = '';
    state.errorMessage = '';
    silentTicks = 0;
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    updateMediaSession();
    emitState();
    startSpectrumMonitor(session, station);
  };

  el.onwaiting = () => {
    if (session !== playSessionId || activeRoute !== 'analyzed') return;
    if (state.status === 'playing') {
      state.status = 'loading';
      emitState();
    }
  };

  el.onerror = () => {
    if (session !== playSessionId || activeRoute !== 'analyzed') return;
    // CORS rechazado o error en ruta analizada -> descartar elemento y cambiar a ruta directa
    fallbackToDirectRoute(session, station);
  };

  el.src = station.url_resolved;
  el.load();
  const p = el.play();
  if (p && typeof p.catch === 'function') {
    p.catch(() => {
      if (session !== playSessionId || activeRoute !== 'analyzed') return;
      fallbackToDirectRoute(session, station);
    });
  }
}

/**
 * Ruta directa por defecto: jamás pasa por Web Audio, reproduce cualquier stream válido.
 */
function startDirectRoute(station, session) {
  activeRoute = 'direct';
  activeAudioEl = audioDirect;
  state.spectrumMode = 'organic';

  applyVolumeToActive();
  updateMediaSession();
  emitState();

  audioDirect.onplaying = () => {
    if (session !== playSessionId || activeRoute !== 'direct') return;
    clearTimers();
    state.status = 'playing';
    state.retryAttempt = 0;
    state.errorKind = '';
    state.errorMessage = '';
    updateMediaSession();
    emitState();
  };

  audioDirect.onwaiting = () => {
    if (session !== playSessionId || activeRoute !== 'direct') return;
    if (state.status === 'playing') {
      state.status = 'loading';
      emitState();
    }
  };

  audioDirect.onerror = () => {
    if (session !== playSessionId || activeRoute !== 'direct') return;
    if (state.status === 'idle' || state.status === 'paused') return;
    handleDirectFailure(session, station);
  };

  audioDirect.src = station.url_resolved;
  audioDirect.load();
  const p = audioDirect.play();
  if (p && typeof p.catch === 'function') {
    p.catch((err) => {
      if (session !== playSessionId || activeRoute !== 'direct') return;
      if (err?.name === 'NotSupportedError') {
        setTerminalError('unsupported', 'Formato de audio no soportado por Chrome.');
        return;
      }
      handleDirectFailure(session, station);
    });
  }
}

/**
 * Descarta el elemento analizado, marca la estación como "sin análisis" en esta sesión
 * y pasa inmediatamente al audio directo con ecualizador orgánico.
 */
function fallbackToDirectRoute(session, station) {
  if (session !== playSessionId) return;
  noAnalysisUuids.add(station.stationuuid);
  stopSpectrumLoop();
  discardAnalyzedElement();
  startDirectRoute(station, session);
}

function setTerminalError(kind, message) {
  clearTimers();
  stopSpectrumLoop();
  discardAnalyzedElement();
  resetDirectElement();
  state.status = 'error';
  state.errorKind = kind;
  state.errorMessage = message;
  updateMediaSession();
  emitState();
}

/**
 * Distingue bloqueo HTTPS, formato no soportado y error de red (con máx. 3 reintentos).
 */
function handleDirectFailure(session, station, customReason = '') {
  if (session !== playSessionId) return;

  const mediaErr = audioDirect.error;

  // Caso 1: Stream sin HTTPS bloqueado o roto en contexto seguro de Chrome
  if (isPlainHttpStream(station)) {
    setTerminalError(
      'https_blocked',
      'Esta estación emite sin HTTPS y Chrome la bloqueó.'
    );
    return;
  }

  // Caso 2: Formato no soportado (código 4 sin fallo de red)
  if (mediaErr && mediaErr.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED && isHlsStation(station)) {
    setTerminalError(
      'unsupported',
      'Formato HLS (.m3u8) no soportado en esta versión.'
    );
    return;
  }

  // Caso 3: Error de red -> reintentar hasta 3 veces con espera creciente
  clearTimers();
  resetDirectElement();

  if (state.retryAttempt < MAX_RETRIES) {
    const delay = RETRY_DELAYS_MS[state.retryAttempt] || 5000;
    state.retryAttempt += 1;
    state.status = 'retrying';
    state.errorKind = 'network';
    state.errorMessage = `Error de red. Reintentando (${state.retryAttempt}/${MAX_RETRIES})…`;
    emitState();

    retryTimer = setTimeout(() => {
      if (session !== playSessionId) return;
      startPlayback(station, { resetRetries: false, forceDirect: true });
    }, delay);
  } else {
    setTerminalError(
      'network',
      customReason || 'La estación no responde tras 3 intentos de conexión.'
    );
  }
}

/**
 * Supervisa el AnalyserNode durante reproducción analizada:
 * - Detecta ceros sostenidos (~1.2 s) y conmuta a #audio-direct para que NUNCA quede mudo.
 * - Envía <=30 fps de 32 bandas promediadas al SW únicamente si hay un popup conectado.
 */
function startSpectrumMonitor(session, station) {
  stopSpectrumLoop();
  if (activeRoute !== 'analyzed' || !analyserNode || !freqData) return;

  spectrumTimer = setInterval(() => {
    if (session !== playSessionId || activeRoute !== 'analyzed' || state.status !== 'playing') {
      stopSpectrumLoop();
      return;
    }

    analyserNode.getByteFrequencyData(freqData);
    const bands = new Array(BAND_COUNT);
    let totalEnergy = 0;
    const usableBins = Math.floor(freqData.length * 0.72);

    for (let i = 0; i < BAND_COUNT; i++) {
      const startBin = Math.floor(Math.pow(i / BAND_COUNT, 1.35) * usableBins);
      const endBin = Math.max(
        startBin + 1,
        Math.floor(Math.pow((i + 1) / BAND_COUNT, 1.35) * usableBins)
      );
      let sum = 0;
      let count = 0;
      for (let b = startBin; b < endBin && b < freqData.length; b++) {
        sum += freqData[b];
        count += 1;
      }
      const avg = count > 0 ? Math.round(sum / count) : 0;
      bands[i] = avg;
      totalEnergy += avg;
    }

    // Si el analizador entrega ceros sostenidos mientras el audio "reproduce" (trampa CORS),
    // descartar el elemento analizado y pasar de inmediato a #audio-direct
    if (!state.muted && state.volume > 0.02 && totalEnergy < 8) {
      silentTicks += 1;
      if (silentTicks >= 36) {
        fallbackToDirectRoute(session, station);
        return;
      }
    } else {
      silentTicks = 0;
    }

    // Solo transmitir datos por mensajería cuando el popup está abierto
    if (spectrumSubscribed) {
      chrome.runtime
        .sendMessage({
          source: 'offscreen',
          type: 'SPECTRUM_FRAME',
          payload: { mode: 'real', bands },
        })
        .catch(() => {
          spectrumSubscribed = false;
        });
    }
  }, SPECTRUM_INTERVAL_MS);
}

function stopSpectrumLoop() {
  if (spectrumTimer) {
    clearInterval(spectrumTimer);
    spectrumTimer = null;
  }
}

function pausePlayback() {
  playSessionId += 1;
  clearTimers();
  stopSpectrumLoop();
  discardAnalyzedElement();
  audioDirect.pause();
  state.status = state.station ? 'paused' : 'idle';
  state.errorKind = '';
  state.errorMessage = '';
  updateMediaSession();
  emitState();
}

function stopPlayback() {
  playSessionId += 1;
  clearTimers();
  stopSpectrumLoop();
  discardAnalyzedElement();
  resetDirectElement();
  state.status = 'idle';
  state.retryAttempt = 0;
  state.errorKind = '';
  state.errorMessage = '';
  updateMediaSession();
  emitState();
}

/**
 * Receptor de comandos desde background.js (único interlocutor).
 */
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== 'offscreen') return false;

  switch (message.type) {
    case 'GET_OFFSCREEN_STATE':
      sendResponse({ ok: true, state: { ...state } });
      return false;

    case 'PLAY_STATION': {
      const { station, volume, muted, spectrumSubscribed: sub } = message.payload || {};
      if (typeof volume === 'number') state.volume = volume;
      if (typeof muted === 'boolean') state.muted = muted;
      if (typeof sub === 'boolean') spectrumSubscribed = sub;
      startPlayback(station, { resetRetries: true, forceDirect: false });
      sendResponse({ ok: true, state: { ...state } });
      return false;
    }

    case 'PAUSE':
      pausePlayback();
      sendResponse({ ok: true, state: { ...state } });
      return false;

    case 'STOP':
      stopPlayback();
      sendResponse({ ok: true, state: { ...state } });
      return false;

    case 'SET_VOLUME': {
      const { volume, muted } = message.payload || {};
      if (typeof volume === 'number') state.volume = Math.max(0, Math.min(1, volume));
      if (typeof muted === 'boolean') state.muted = muted;
      applyVolumeToActive();
      emitState();
      sendResponse({ ok: true, state: { ...state } });
      return false;
    }

    case 'SET_SPECTRUM_SUBSCRIBED':
      spectrumSubscribed = Boolean(message.payload?.active);
      sendResponse({ ok: true });
      return false;

    default:
      sendResponse({ ok: false, error: 'Comando offscreen desconocido' });
      return false;
  }
});
