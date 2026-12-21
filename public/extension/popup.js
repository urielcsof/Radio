/**
 * OndaPulse v2 — Controlador del Popup (solo interfaz)
 *
 * Reglas estrictas de arquitectura:
 * - NO contiene elemento <audio> de reproducción.
 * - NO llama a chrome.storage.local (el Service Worker es la única fuente de verdad).
 * - Se comunica con background.js por un puerto persistente chrome.runtime.connect({ name: 'popup' }).
 * - Debounce de 300 ms con cancelación AbortController.
 * - Renderiza bloques de 50 sin innerHTML para datos externos (prevención XSS).
 * - Detecta soporte nativo HLS (canPlayType) y muestra aviso claro en estaciones HLS no soportadas.
 */

import {
  PAGE_LIMIT,
  configureMirrorPersistence,
  deduplicateByUuid,
  fetchFilterFacets,
  searchStations,
} from './js/api.js';
import {
  createStarSvg,
  createStationAvatar,
  formatStationMeta,
  formatTagsLine,
  showToast,
} from './js/ui.js';
import { NeonVisualizer } from './js/visualizer.js';

const RENDER_CHUNK = 25;
const DEBOUNCE_MS = 300;
const NATIVE_HLS_SUPPORTED = (() => {
  const probe = document.createElement('audio');
  return Boolean(
    probe.canPlayType('application/vnd.apple.mpegurl') ||
      probe.canPlayType('application/x-mpegURL')
  );
})();

const dom = {
  btnVizStyle: document.getElementById('btn-viz-style'),
  btnExportFavs: document.getElementById('btn-export-favs'),
  btnImportFavs: document.getElementById('btn-import-favs'),
  inputImportFile: document.getElementById('input-import-file'),

  playerAvatarSlot: document.getElementById('player-avatar-slot'),
  playerStationName: document.getElementById('player-station-name'),
  playerStationMeta: document.getElementById('player-station-meta'),
  playerStatusText: document.getElementById('player-status-text'),
  btnErrorNext: document.getElementById('btn-error-next'),
  btnPlayerFav: document.getElementById('btn-player-fav'),

  canvas: document.getElementById('equalizer-canvas'),
  btnPrev: document.getElementById('btn-prev'),
  btnPlayPause: document.getElementById('btn-play-pause'),
  iconPlay: document.getElementById('icon-play'),
  iconPause: document.getElementById('icon-pause'),
  btnStop: document.getElementById('btn-stop'),
  btnNext: document.getElementById('btn-next'),
  btnShuffle: document.getElementById('btn-shuffle'),
  btnMute: document.getElementById('btn-mute'),
  iconVolOn: document.getElementById('icon-vol-on'),
  iconVolMuted: document.getElementById('icon-vol-muted'),
  volumeSlider: document.getElementById('volume-slider'),
  volumeLabel: document.getElementById('volume-label'),

  tabs: Array.from(document.querySelectorAll('.tab-btn')),
  tabFavCount: document.getElementById('tab-fav-count'),

  searchPanel: document.getElementById('search-panel'),
  searchInput: document.getElementById('search-input'),
  btnToggleFilters: document.getElementById('btn-toggle-filters'),
  filtersDrawer: document.getElementById('filters-drawer'),
  filterCountry: document.getElementById('filter-country'),
  filterTag: document.getElementById('filter-tag'),
  filterLanguage: document.getElementById('filter-language'),
  filterOrder: document.getElementById('filter-order'),
  toggleIncludeHttp: document.getElementById('toggle-include-http'),

  listSubbar: document.getElementById('list-subbar'),
  listSubbarText: document.getElementById('list-subbar-text'),
  btnClearRecents: document.getElementById('btn-clear-recents'),

  stationsScroll: document.getElementById('stations-scroll'),
  stationsList: document.getElementById('stations-list'),
  listSentinel: document.getElementById('list-sentinel'),
  listState: document.getElementById('list-state'),
  toast: document.getElementById('toast'),
};

const state = {
  initialized: false,
  activeTab: 'discover',
  favorites: [],
  recents: [],
  stations: [],
  seenUuids: new Set(),
  renderedCount: 0,
  apiOffset: 0,
  hasMoreRemote: true,
  isFetching: false,
  facetsLoaded: false,
  preferences: {
    includeHttp: false,
    visualizerStyle: 'bars',
    activeTab: 'discover',
  },
  filters: {
    name: '',
    countrycode: '',
    tag: '',
    language: '',
    order: 'clickcount',
  },
  playback: {
    status: 'idle',
    station: null,
    volume: 0.8,
    muted: false,
    retryAttempt: 0,
    maxRetries: 3,
    errorKind: '',
    errorMessage: '',
    spectrumMode: 'organic',
  },
};

let port = null;
let reqSeq = 0;
const pendingReplies = new Map();
let activeSearchController = null;
let loadRequestToken = 0;
let searchDebounceTimer = null;
let visualizer = null;
let lastAnnouncedStatus = '';

/**
 * Abre conexión de larga duración con el Service Worker.
 */
function connectPort() {
  port = chrome.runtime.connect({ name: 'popup' });

  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'COMMAND_REPLY' && msg.requestId) {
      const resolver = pendingReplies.get(msg.requestId);
      if (resolver) {
        pendingReplies.delete(msg.requestId);
        resolver(msg);
      }
      return;
    }

    if (msg.type === 'SPECTRUM_FRAME' && msg.payload && visualizer) {
      visualizer.pushRealSpectrum(msg.payload.bands, msg.payload.mode);
      return;
    }

    if (msg.type === 'STATE_SYNC' && msg.payload) {
      applySyncedState(msg.payload);
    }
  });

  port.onDisconnect.addListener(() => {
    for (const [, resolve] of pendingReplies) {
      resolve({ ok: false, error: 'Conexión con el reproductor cerrada.' });
    }
    pendingReplies.clear();
  });
}

function sendPortCommand(type, payload = {}) {
  return new Promise((resolve) => {
    if (!port) {
      resolve({ ok: false, error: 'Sin conexión con el Service Worker.' });
      return;
    }
    reqSeq += 1;
    const requestId = `req_${reqSeq}`;
    pendingReplies.set(requestId, resolve);
    try {
      port.postMessage({ type, payload, requestId });
    } catch {
      pendingReplies.delete(requestId);
      resolve({ ok: false, error: 'No se pudo enviar el comando.' });
    }
  });
}

function isFavoriteUuid(uuid) {
  if (!uuid) return false;
  return state.favorites.some((f) => f.stationuuid === uuid);
}

/**
 * Aplica el estado maestro recibido desde background.js.
 */
function applySyncedState(sync) {
  const prevFavLen = state.favorites.length;
  const prevRecentsLen = state.recents.length;

  state.playback = {
    status: sync.status || 'idle',
    station: sync.station || null,
    volume: typeof sync.volume === 'number' ? sync.volume : 0.8,
    muted: Boolean(sync.muted),
    retryAttempt: Number(sync.retryAttempt) || 0,
    maxRetries: Number(sync.maxRetries) || 3,
    errorKind: sync.errorKind || '',
    errorMessage: sync.errorMessage || '',
    spectrumMode: sync.spectrumMode === 'real' ? 'real' : 'organic',
  };

  state.favorites = Array.isArray(sync.favorites) ? sync.favorites : [];
  state.recents = Array.isArray(sync.recents) ? sync.recents : [];
  if (sync.preferences) {
    state.preferences = { ...state.preferences, ...sync.preferences };
  }

  dom.tabFavCount.textContent = String(state.favorites.length);
  dom.toggleIncludeHttp.checked = Boolean(state.preferences.includeHttp);
  visualizer?.setStyle(state.preferences.visualizerStyle);

  if (!state.initialized) {
    state.initialized = true;
    state.activeTab = state.preferences.activeTab || 'discover';
    syncTabButtons();

    configureMirrorPersistence(sync.lastMirror, (workingMirror) => {
      sendPortCommand('SAVE_WORKING_MIRROR', { mirror: workingMirror });
    });

    loadActiveTab(true);
  } else {
    if (state.activeTab === 'favorites' && state.favorites.length !== prevFavLen) {
      loadActiveTab(true);
    } else if (state.activeTab === 'recents' && state.recents.length !== prevRecentsLen) {
      loadActiveTab(true);
    } else {
      refreshRowStarIndicators();
    }
  }

  renderPlayerDeck();
}

function syncTabButtons() {
  for (const btn of dom.tabs) {
    const active = btn.dataset.tab === state.activeTab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  }
}

function renderPlayerDeck() {
  const {
    status,
    station,
    volume,
    muted,
    retryAttempt,
    maxRetries,
    errorMessage,
    spectrumMode,
  } = state.playback;

  if (station) {
    dom.playerStationName.textContent = station.name;
    dom.playerStationMeta.textContent =
      formatStationMeta(station) || formatTagsLine(station) || 'Radio por internet';

    dom.playerAvatarSlot.textContent = '';
    dom.playerAvatarSlot.appendChild(createStationAvatar(station, 'player-avatar'));

    const fav = isFavoriteUuid(station.stationuuid);
    dom.btnPlayerFav.disabled = false;
    dom.btnPlayerFav.setAttribute('aria-pressed', String(fav));
    dom.btnPlayerFav.setAttribute(
      'aria-label',
      fav ? 'Quitar estación actual de favoritos' : 'Guardar estación actual en favoritos'
    );
  } else {
    dom.playerStationName.textContent = 'Selecciona una estación';
    dom.playerStationMeta.textContent = 'Explora miles de radios gratuitas en vivo';
    dom.playerAvatarSlot.textContent = '';
    dom.playerAvatarSlot.appendChild(
      createStationAvatar({ stationuuid: 'default', name: 'OP' }, 'player-avatar')
    );
    dom.btnPlayerFav.disabled = true;
    dom.btnPlayerFav.setAttribute('aria-pressed', 'false');
  }

  const isBusyOrPlaying =
    status === 'playing' || status === 'loading' || status === 'retrying';
  dom.iconPlay.hidden = isBusyOrPlaying;
  dom.iconPause.hidden = !isBusyOrPlaying;
  dom.btnPlayPause.setAttribute(
    'aria-label',
    isBusyOrPlaying ? 'Pausar (Espacio)' : 'Reproducir (Espacio)'
  );

  // Actualizar texto aria-live solo cuando cambie el mensaje real (evita saturar lectores)
  let nextStatusText = station ? 'Listo para reproducir' : 'Listo';
  if (status === 'playing') nextStatusText = 'En vivo';
  else if (status === 'loading') nextStatusText = 'Conectando…';
  else if (status === 'retrying')
    nextStatusText = `Reconectando (${retryAttempt}/${maxRetries})…`;
  else if (status === 'paused') nextStatusText = 'Pausado';
  else if (status === 'error') nextStatusText = errorMessage || 'Error de reproducción.';

  dom.playerStatusText.dataset.status = status;
  if (nextStatusText !== lastAnnouncedStatus) {
    lastAnnouncedStatus = nextStatusText;
    dom.playerStatusText.textContent = nextStatusText;
  }
  dom.btnErrorNext.hidden = status !== 'error';

  const pct = Math.round((muted ? 0 : volume) * 100);
  dom.volumeSlider.value = String(Math.round(volume * 100));
  dom.volumeLabel.textContent = `${pct}%`;
  dom.iconVolOn.hidden = muted || volume === 0;
  dom.iconVolMuted.hidden = !(muted || volume === 0);

  visualizer?.setPlaybackState({
    isPlaying: status === 'playing',
    isLoading: status === 'loading' || status === 'retrying',
    mode: spectrumMode,
    volume,
    muted,
  });

  highlightActiveRow();
}

function highlightActiveRow() {
  const activeUuid = state.playback.station?.stationuuid || '';
  const rows = dom.stationsList.querySelectorAll('.station-row');
  for (const row of rows) {
    row.classList.toggle('active', Boolean(activeUuid && row.dataset.uuid === activeUuid));
  }
}

function refreshRowStarIndicators() {
  const rows = dom.stationsList.querySelectorAll('.station-row');
  for (const row of rows) {
    const favBtn = row.querySelector('.fav-btn');
    if (!favBtn) continue;
    const fav = isFavoriteUuid(row.dataset.uuid);
    favBtn.setAttribute('aria-pressed', String(fav));
  }
}

function renderStationsReset() {
  dom.stationsList.textContent = '';
  state.renderedCount = 0;
  dom.listState.hidden = true;

  if (state.stations.length === 0) {
    renderEmptyState();
    return;
  }

  appendNextChunk();
  sendPortCommand('SET_PLAYLIST', {
    playlist: state.stations.filter((s) => !(s.hls === 1 && !NATIVE_HLS_SUPPORTED)).slice(0, 150),
  });
}

function appendNextChunk() {
  const start = state.renderedCount;
  const end = Math.min(state.stations.length, start + RENDER_CHUNK);
  if (start >= end) return;

  const activeUuid = state.playback.station?.stationuuid || '';
  const frag = document.createDocumentFragment();
  for (let i = start; i < end; i++) {
    frag.appendChild(createStationRow(state.stations[i], activeUuid));
  }
  dom.stationsList.appendChild(frag);
  state.renderedCount = end;
}

function createStationRow(station, activeUuid) {
  const isFav = isFavoriteUuid(station.stationuuid);
  const hlsUnsupported = station.hls === 1 && !NATIVE_HLS_SUPPORTED;

  const li = document.createElement('li');
  li.className = `station-row${activeUuid && station.stationuuid === activeUuid ? ' active' : ''}${
    hlsUnsupported ? ' hls-unsupported' : ''
  }`;
  li.dataset.uuid = station.stationuuid;

  const mainBtn = document.createElement('button');
  mainBtn.type = 'button';
  mainBtn.className = 'station-main-btn';
  mainBtn.setAttribute(
    'aria-label',
    hlsUnsupported
      ? `${station.name} — formato HLS no soportado en esta versión`
      : `Reproducir ${station.name}`
  );

  const avatarWrap = document.createElement('div');
  avatarWrap.className = 'station-avatar-wrap';
  avatarWrap.appendChild(createStationAvatar(station, 'station-avatar'));

  const textCol = document.createElement('div');
  textCol.className = 'station-text';

  const nameEl = document.createElement('span');
  nameEl.className = 'station-name';
  nameEl.textContent = station.name;

  const metaEl = document.createElement('span');
  metaEl.className = 'station-meta';
  metaEl.textContent = formatStationMeta(station) || 'Transmisión en vivo';

  textCol.appendChild(nameEl);
  textCol.appendChild(metaEl);

  if (hlsUnsupported) {
    const noticeEl = document.createElement('span');
    noticeEl.className = 'station-notice';
    noticeEl.textContent = 'HLS · formato no soportado en esta versión';
    textCol.appendChild(noticeEl);
  } else {
    const tagsLine = formatTagsLine(station);
    if (tagsLine) {
      const tagsEl = document.createElement('span');
      tagsEl.className = 'station-tags';
      tagsEl.textContent = tagsLine;
      textCol.appendChild(tagsEl);
    }
  }

  mainBtn.appendChild(avatarWrap);
  mainBtn.appendChild(textCol);
  mainBtn.addEventListener('click', () => handleStationClick(station));

  const favBtn = document.createElement('button');
  favBtn.type = 'button';
  favBtn.className = 'fav-btn';
  favBtn.setAttribute('aria-pressed', String(isFav));
  favBtn.setAttribute(
    'aria-label',
    isFav ? `Quitar ${station.name} de favoritos` : `Guardar ${station.name} en favoritos`
  );
  favBtn.title = isFav ? 'Quitar de favoritos' : 'Añadir a favoritos';
  favBtn.appendChild(createStarSvg());

  favBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    await handleToggleFavorite(station);
  });

  li.appendChild(mainBtn);
  li.appendChild(favBtn);
  return li;
}

async function handleStationClick(station) {
  if (station.hls === 1 && !NATIVE_HLS_SUPPORTED) {
    showToast(
      dom.toast,
      'Esta estación emite en HLS (.m3u8): formato no soportado en esta versión.',
      'error'
    );
  }
  const playable = state.stations
    .filter((s) => !(s.hls === 1 && !NATIVE_HLS_SUPPORTED))
    .slice(0, 150);
  const res = await sendPortCommand('PLAY_STATION', {
    station,
    playlist: playable.length > 0 ? playable : [station],
  });
  if (!res.ok && res.error) {
    showToast(dom.toast, res.error, 'error');
  }
}

async function handleToggleFavorite(station) {
  const res = await sendPortCommand('TOGGLE_FAVORITE', { station });
  if (!res.ok) {
    showToast(dom.toast, res.error || 'No se pudo actualizar favoritos.', 'error');
    return;
  }
  if (res.data?.warning) {
    showToast(dom.toast, res.data.warning, 'info');
  } else {
    showToast(
      dom.toast,
      res.data?.added ? 'Añadida a Favoritos' : 'Eliminada de Favoritos',
      'info'
    );
  }
}

function renderLoadingSkeletons() {
  dom.listState.hidden = true;
  dom.stationsList.textContent = '';
  const frag = document.createDocumentFragment();
  for (let i = 0; i < 6; i++) {
    const sk = document.createElement('li');
    sk.className = 'skeleton-row';
    sk.setAttribute('aria-hidden', 'true');
    frag.appendChild(sk);
  }
  dom.stationsList.appendChild(frag);
}

function renderEmptyState() {
  dom.listState.hidden = false;
  dom.listState.textContent = '';

  const title = document.createElement('p');
  title.className = 'list-state-title';

  const desc = document.createElement('p');

  if (state.activeTab === 'favorites') {
    title.textContent = 'Aún no tienes favoritos';
    desc.textContent =
      'Marca cualquier estación con la estrella o pulsa F mientras escuchas para guardarla aquí.';
  } else if (state.activeTab === 'recents') {
    title.textContent = 'Sin historial reciente';
    desc.textContent = 'Aquí se guardan hasta las últimas 30 estaciones reproducidas.';
  } else {
    title.textContent = 'Sin resultados para estos filtros';
    desc.textContent = 'Prueba otro término o cambia los filtros de país, género o idioma.';
  }

  dom.listState.appendChild(title);
  dom.listState.appendChild(desc);
}

function renderErrorState(message) {
  dom.stationsList.textContent = '';
  dom.listState.hidden = false;
  dom.listState.textContent = '';

  const title = document.createElement('p');
  title.className = 'list-state-title';
  title.textContent = 'No se pudo cargar el catálogo';

  const desc = document.createElement('p');
  desc.textContent = message;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'list-state-retry';
  btn.textContent = 'Reintentar';
  btn.addEventListener('click', () => loadActiveTab(true));

  dom.listState.appendChild(title);
  dom.listState.appendChild(desc);
  dom.listState.appendChild(btn);
}

function updateSubbar() {
  if (state.activeTab === 'recents' && state.recents.length > 0) {
    dom.listSubbar.hidden = false;
    dom.listSubbarText.textContent = `${state.recents.length} estaciones recientes`;
    dom.btnClearRecents.hidden = false;
  } else if (state.activeTab === 'mexico') {
    dom.listSubbar.hidden = false;
    dom.listSubbarText.textContent = 'Catálogo en vivo de México (Radio Browser · MX)';
    dom.btnClearRecents.hidden = true;
  } else {
    dom.listSubbar.hidden = true;
  }
}

/**
 * Carga la pestaña activa con cancelación de peticiones anteriores (AbortController).
 */
async function loadActiveTab(reset = true) {
  if (activeSearchController) {
    activeSearchController.abort();
    activeSearchController = null;
  }

  const tab = state.activeTab;
  const isRemote = tab === 'discover' || tab === 'mexico';

  dom.btnToggleFilters.hidden = !isRemote;
  if (!isRemote) {
    dom.filtersDrawer.hidden = true;
    dom.btnToggleFilters.setAttribute('aria-expanded', 'false');
  }
  dom.filterCountry.disabled = tab === 'mexico';
  updateSubbar();

  if (tab === 'favorites') {
    const q = state.filters.name.trim().toLowerCase();
    state.stations = state.favorites.filter(
      (s) =>
        !q ||
        s.name.toLowerCase().includes(q) ||
        (s.tags || '').toLowerCase().includes(q) ||
        (s.country || '').toLowerCase().includes(q)
    );
    state.hasMoreRemote = false;
    renderStationsReset();
    return;
  }

  if (tab === 'recents') {
    const q = state.filters.name.trim().toLowerCase();
    state.stations = state.recents.filter(
      (s) =>
        !q ||
        s.name.toLowerCase().includes(q) ||
        (s.tags || '').toLowerCase().includes(q)
    );
    state.hasMoreRemote = false;
    renderStationsReset();
    return;
  }

  if (reset) {
    state.apiOffset = 0;
    state.hasMoreRemote = true;
    state.stations = [];
    state.seenUuids = new Set();
    state.isFetching = false;
    dom.stationsScroll.scrollTop = 0;
    renderLoadingSkeletons();
  } else if (!state.hasMoreRemote || state.isFetching) {
    return;
  }

  const myToken = ++loadRequestToken;
  state.isFetching = true;

  const controller = new AbortController();
  activeSearchController = controller;

  try {
    const fetched = await searchStations(
      {
        name: state.filters.name,
        countrycode: tab === 'mexico' ? 'MX' : state.filters.countrycode,
        tag: state.filters.tag,
        language: state.filters.language,
        order: state.filters.order,
        includeHttp: state.preferences.includeHttp,
        offset: state.apiOffset,
        limit: PAGE_LIMIT,
      },
      controller.signal
    );

    if (controller.signal.aborted || myToken !== loadRequestToken) return;

    const uniqueNew = deduplicateByUuid(fetched, state.seenUuids);
    state.apiOffset += PAGE_LIMIT;
    if (fetched.length < PAGE_LIMIT) {
      state.hasMoreRemote = false;
    }

    if (reset) {
      state.stations = uniqueNew;
      renderStationsReset();
    } else if (uniqueNew.length > 0) {
      state.stations.push(...uniqueNew);
      appendNextChunk();
      sendPortCommand('SET_PLAYLIST', {
        playlist: state.stations
          .filter((s) => !(s.hls === 1 && !NATIVE_HLS_SUPPORTED))
          .slice(0, 150),
      });
    }
  } catch (err) {
    if (err?.name === 'AbortError' || myToken !== loadRequestToken) return;
    if (reset) {
      renderErrorState(err?.message || 'Error al consultar el catálogo de Radio Browser.');
    }
  } finally {
    if (myToken === loadRequestToken) {
      state.isFetching = false;
      activeSearchController = null;
    }
  }
}

async function loadFacetsOnce() {
  if (state.facetsLoaded) return;
  state.facetsLoaded = true;
  try {
    const facets = await fetchFilterFacets();
    populateSelect(
      dom.filterCountry,
      facets.countries.map((c) => ({ value: c.code, label: `${c.name} (${c.count})` })),
      'Todos los países'
    );
    populateSelect(
      dom.filterTag,
      facets.tags.map((t) => ({ value: t.name, label: `${t.name} (${t.count})` })),
      'Todos los géneros'
    );
    populateSelect(
      dom.filterLanguage,
      facets.languages.map((l) => ({ value: l.name, label: `${l.name} (${l.count})` })),
      'Todos los idiomas'
    );
  } catch {
    state.facetsLoaded = false;
  }
}

function populateSelect(selectEl, items, defaultLabel) {
  const prev = selectEl.value;
  selectEl.textContent = '';
  const def = document.createElement('option');
  def.value = '';
  def.textContent = defaultLabel;
  selectEl.appendChild(def);

  for (const item of items) {
    const opt = document.createElement('option');
    opt.value = item.value;
    opt.textContent = item.label;
    selectEl.appendChild(opt);
  }
  selectEl.value = prev;
}

function exportFavoritesJson() {
  if (state.favorites.length === 0) {
    showToast(dom.toast, 'No hay favoritos para exportar todavía.');
    return;
  }
  const payload = JSON.stringify(
    {
      app: 'OndaPulse',
      schemaVersion: 2,
      exportedAt: new Date().toISOString(),
      count: state.favorites.length,
      favorites: state.favorites,
    },
    null,
    2
  );
  const blob = new Blob([payload], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `ondapulse-favoritos-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast(dom.toast, `Exportados ${state.favorites.length} favoritos.`);
}

async function handleImportSelected(event) {
  const file = event.target.files?.[0];
  event.target.value = '';
  if (!file) return;

  try {
    const jsonText = await file.text();
    const res = await sendPortCommand('IMPORT_FAVORITES_JSON', { jsonText });
    if (!res.ok) {
      showToast(dom.toast, res.error || 'Archivo JSON inválido.', 'error');
      return;
    }
    const added = res.data?.addedCount || 0;
    showToast(
      dom.toast,
      added > 0
        ? `Importadas ${added} estaciones nuevas.`
        : 'Todas las estaciones válidas del archivo ya estaban guardadas.'
    );
  } catch {
    showToast(dom.toast, 'No se pudo leer el archivo seleccionado.', 'error');
  }
}

/**
 * Atajos de teclado seguros: verifican event.target antes de actuar para no interferir
 * al escribir en el buscador o cuando un control interactivo (botón, slider, select) tiene el foco.
 */
function setupKeyboardShortcuts() {
  document.addEventListener('keydown', (e) => {
    const target = e.target;
    const tag = target?.tagName?.toLowerCase() || '';
    const isTypingField =
      tag === 'input' ||
      tag === 'textarea' ||
      tag === 'select' ||
      Boolean(target?.isContentEditable);

    if (isTypingField) return;

    const isFocusedInteractiveControl =
      tag === 'button' || tag === 'a' || target?.getAttribute?.('role') === 'tab';

    if (e.code === 'Space') {
      if (isFocusedInteractiveControl) return;
      e.preventDefault();
      triggerTogglePlay();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      adjustVolume(0.05);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      adjustVolume(-0.05);
    } else if (e.key === 'ArrowRight') {
      if (isFocusedInteractiveControl) return;
      e.preventDefault();
      sendPortCommand('NEXT_STATION');
    } else if (e.key === 'ArrowLeft') {
      if (isFocusedInteractiveControl) return;
      e.preventDefault();
      sendPortCommand('PREV_STATION');
    } else if ((e.key === 'f' || e.key === 'F') && state.playback.station) {
      e.preventDefault();
      handleToggleFavorite(state.playback.station);
    }
  });
}

function triggerTogglePlay() {
  const firstPlayable = state.stations.find(
    (s) => !(s.hls === 1 && !NATIVE_HLS_SUPPORTED)
  );
  sendPortCommand('TOGGLE_PLAY', {
    fallbackStation: state.playback.station || firstPlayable || null,
    playlist: state.stations
      .filter((s) => !(s.hls === 1 && !NATIVE_HLS_SUPPORTED))
      .slice(0, 150),
  });
}

function adjustVolume(delta) {
  const next = Math.max(
    0,
    Math.min(1, Math.round((state.playback.volume + delta) * 100) / 100)
  );
  sendPortCommand('SET_VOLUME', { volume: next });
}

function setupInfiniteScroll() {
  const observer = new IntersectionObserver(
    (entries) => {
      if (!entries[0]?.isIntersecting) return;
      if (!state.initialized || state.stations.length === 0) return;

      if (state.renderedCount < state.stations.length) {
        appendNextChunk();
      } else if (
        (state.activeTab === 'discover' || state.activeTab === 'mexico') &&
        state.hasMoreRemote &&
        !state.isFetching
      ) {
        loadActiveTab(false);
      }
    },
    { root: dom.stationsScroll, rootMargin: '150px' }
  );
  observer.observe(dom.listSentinel);
}

function bindEvents() {
  dom.btnPlayPause.addEventListener('click', triggerTogglePlay);
  dom.btnStop.addEventListener('click', () => sendPortCommand('STOP'));
  dom.btnPrev.addEventListener('click', () => sendPortCommand('PREV_STATION'));
  dom.btnNext.addEventListener('click', () => sendPortCommand('NEXT_STATION'));
  dom.btnErrorNext.addEventListener('click', () => sendPortCommand('NEXT_STATION'));
  dom.btnShuffle.addEventListener('click', () => sendPortCommand('SHUFFLE_STATION'));
  dom.btnMute.addEventListener('click', () => sendPortCommand('TOGGLE_MUTE'));

  dom.volumeSlider.addEventListener('input', (e) => {
    sendPortCommand('SET_VOLUME', { volume: Number(e.target.value) / 100 });
  });

  dom.btnPlayerFav.addEventListener('click', () => {
    if (state.playback.station) handleToggleFavorite(state.playback.station);
  });

  dom.btnVizStyle.addEventListener('click', async () => {
    const next = state.preferences.visualizerStyle === 'bars' ? 'curve' : 'bars';
    await sendPortCommand('UPDATE_PREFERENCES', { visualizerStyle: next });
    showToast(
      dom.toast,
      next === 'bars' ? 'Ecualizador: Barras neón' : 'Ecualizador: Curva espectral'
    );
  });

  dom.btnExportFavs.addEventListener('click', exportFavoritesJson);
  dom.btnImportFavs.addEventListener('click', () => dom.inputImportFile.click());
  dom.inputImportFile.addEventListener('change', handleImportSelected);

  for (const btn of dom.tabs) {
    btn.addEventListener('click', async () => {
      const nextTab = btn.dataset.tab;
      if (!nextTab || nextTab === state.activeTab) return;
      state.activeTab = nextTab;
      syncTabButtons();
      sendPortCommand('UPDATE_PREFERENCES', { activeTab: nextTab });
      loadActiveTab(true);
    });
  }

  // Buscador con debounce de 300 ms
  dom.searchInput.addEventListener('input', (e) => {
    state.filters.name = e.target.value;
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => {
      loadActiveTab(true);
    }, DEBOUNCE_MS);
  });

  dom.btnToggleFilters.addEventListener('click', () => {
    const willOpen = dom.filtersDrawer.hidden;
    dom.filtersDrawer.hidden = !willOpen;
    dom.btnToggleFilters.setAttribute('aria-expanded', String(willOpen));
    if (willOpen) loadFacetsOnce();
  });

  dom.filterCountry.addEventListener('change', (e) => {
    state.filters.countrycode = e.target.value;
    loadActiveTab(true);
  });

  dom.filterTag.addEventListener('change', (e) => {
    state.filters.tag = e.target.value;
    loadActiveTab(true);
  });

  dom.filterLanguage.addEventListener('change', (e) => {
    state.filters.language = e.target.value;
    loadActiveTab(true);
  });

  dom.filterOrder.addEventListener('change', (e) => {
    state.filters.order = e.target.value;
    loadActiveTab(true);
  });

  dom.toggleIncludeHttp.addEventListener('change', async (e) => {
    const includeHttp = Boolean(e.target.checked);
    state.preferences.includeHttp = includeHttp;
    await sendPortCommand('UPDATE_PREFERENCES', { includeHttp });
    loadActiveTab(true);
  });

  dom.btnClearRecents.addEventListener('click', async () => {
    await sendPortCommand('CLEAR_RECENTS');
    showToast(dom.toast, 'Historial reciente eliminado.');
  });

  window.addEventListener('offline', () => {
    showToast(dom.toast, 'Sin conexión a internet.', 'error');
  });
  window.addEventListener('online', () => {
    showToast(dom.toast, 'Conexión restablecida.');
  });

  window.addEventListener('pagehide', () => {
    visualizer?.stop();
    try {
      port?.disconnect();
    } catch {
      // Ignorar
    }
  });
}

function init() {
  visualizer = new NeonVisualizer(dom.canvas);
  visualizer.start();

  bindEvents();
  setupInfiniteScroll();
  setupKeyboardShortcuts();
  connectPort();

  // Respaldo de arranque: si el Service Worker tarda en despertar, iniciar carga sin dejar el popup vacío
  setTimeout(() => {
    if (!state.initialized) {
      state.initialized = true;
      loadActiveTab(true);
    }
  }, 500);
}

init();
