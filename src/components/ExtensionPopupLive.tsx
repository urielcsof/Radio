import {
  Activity,
  Download,
  Pause,
  Play,
  Search,
  Shuffle,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Square,
  Star,
  Upload,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  PAGE_LIMIT,
  deduplicateByUuid,
  fetchFilterFacets,
  formatStationMeta,
  isSafeHttpUrl,
  normalizeStation,
  searchStations,
} from '../lib/radioApi';
import { NATIVE_HLS_SUPPORTED, radioEngine } from '../lib/webAudioEngine';
import type {
  FilterFacets,
  PlaybackState,
  PopupTab,
  RadioStation,
  VisualizerStyle,
} from '../types/radio';
import { EqualizerCanvas } from './EqualizerCanvas';
import { StationAvatar } from './StationAvatar';

interface ExtensionPopupLiveProps {
  playback: PlaybackState;
  favorites: RadioStation[];
  recents: RadioStation[];
  includeHttp: boolean;
  onToggleIncludeHttp: (val: boolean) => void;
  onToggleFavorite: (station: RadioStation) => void;
  onImportFavorites: (imported: RadioStation[]) => number;
  onClearRecents: () => void;
}

const RENDER_CHUNK = 25;
const DEBOUNCE_MS = 300;
const MAX_IMPORT_BYTES = 2 * 1024 * 1024;

export function ExtensionPopupLive({
  playback,
  favorites,
  recents,
  includeHttp,
  onToggleIncludeHttp,
  onToggleFavorite,
  onImportFavorites,
  onClearRecents,
}: ExtensionPopupLiveProps) {
  const [activeTab, setActiveTab] = useState<PopupTab>('discover');
  const [visualizerStyle, setVisualizerStyle] = useState<VisualizerStyle>('bars');

  const [searchInput, setSearchInput] = useState('');
  const [debouncedName, setDebouncedName] = useState('');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [countrycode, setCountrycode] = useState('');
  const [tag, setTag] = useState('');
  const [language, setLanguage] = useState('');
  const [order, setOrder] = useState('clickcount');

  const [facets, setFacets] = useState<FilterFacets>({
    countries: [],
    tags: [],
    languages: [],
  });
  const facetsLoadedRef = useRef(false);

  const [stations, setStations] = useState<RadioStation[]>([]);
  const [visibleCount, setVisibleCount] = useState(RENDER_CHUNK);
  const [loading, setLoading] = useState(true);
  const [fetchingMore, setFetchingMore] = useState(false);
  const [hasMoreRemote, setHasMoreRemote] = useState(true);
  const [apiOffset, setApiOffset] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; tone: 'info' | 'error' } | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const requestTokenRef = useRef(0);
  const isFetchingRef = useRef(false);

  const showToast = useCallback((text: string, tone: 'info' | 'error' = 'info') => {
    setToast({ text, tone });
    window.setTimeout(() => {
      setToast((prev) => (prev?.text === text ? null : prev));
    }, 3200);
  }, []);

  // Debounce 300 ms
  useEffect(() => {
    const id = window.setTimeout(() => setDebouncedName(searchInput), DEBOUNCE_MS);
    return () => window.clearTimeout(id);
  }, [searchInput]);

  const handleToggleFilters = async () => {
    const next = !filtersOpen;
    setFiltersOpen(next);
    if (next && !facetsLoadedRef.current) {
      facetsLoadedRef.current = true;
      try {
        const data = await fetchFilterFacets();
        setFacets(data);
      } catch {
        facetsLoadedRef.current = false;
      }
    }
  };

  const fetchRemotePage = useCallback(
    async (reset: boolean, currentOffset = 0) => {
      if (activeTab !== 'discover' && activeTab !== 'mexico') return;
      if (!reset && isFetchingRef.current) return;

      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }

      const token = ++requestTokenRef.current;
      isFetchingRef.current = true;

      if (reset) {
        setLoading(true);
        setFetchingMore(false);
        setErrorMsg(null);
        setVisibleCount(RENDER_CHUNK);
        if (scrollRef.current) scrollRef.current.scrollTop = 0;
      } else {
        setFetchingMore(true);
      }

      const ctrl = new AbortController();
      abortRef.current = ctrl;

      try {
        const fetched = await searchStations(
          {
            name: debouncedName,
            countrycode: activeTab === 'mexico' ? 'MX' : countrycode,
            tag,
            language,
            order,
            includeHttp,
            offset: currentOffset,
            limit: PAGE_LIMIT,
          },
          ctrl.signal
        );
        if (ctrl.signal.aborted || token !== requestTokenRef.current) return;

        if (reset) {
          setStations(fetched);
          radioEngine.setPlaylist(fetched);
          setApiOffset(PAGE_LIMIT);
          setHasMoreRemote(fetched.length >= PAGE_LIMIT);
        } else {
          setStations((prev) => {
            const seen = new Set(prev.map((s) => s.stationuuid));
            const uniqueNew = deduplicateByUuid(
              fetched as unknown as Record<string, unknown>[],
              seen
            );
            const nextList = [...prev, ...uniqueNew];
            radioEngine.setPlaylist(nextList);
            return nextList;
          });
          setApiOffset(currentOffset + PAGE_LIMIT);
          setHasMoreRemote(fetched.length >= PAGE_LIMIT);
        }
      } catch (err) {
        if (
          token !== requestTokenRef.current ||
          (err instanceof DOMException && err.name === 'AbortError')
        ) {
          return;
        }
        if (reset) {
          setStations([]);
          setErrorMsg(
            err instanceof Error
              ? err.message
              : 'No se pudo conectar con Radio Browser.'
          );
        }
      } finally {
        if (token === requestTokenRef.current) {
          isFetchingRef.current = false;
          setLoading(false);
          setFetchingMore(false);
        }
      }
    },
    [activeTab, countrycode, debouncedName, includeHttp, language, order, tag]
  );

  // Carga de pestañas remotas (Descubrir / México) independiente de favoritos y recientes
  useEffect(() => {
    if (activeTab === 'discover' || activeTab === 'mexico') {
      fetchRemotePage(true, 0);
    }
    return () => {
      if (activeTab === 'discover' || activeTab === 'mexico') {
        requestTokenRef.current += 1;
        isFetchingRef.current = false;
        if (abortRef.current) {
          abortRef.current.abort();
          abortRef.current = null;
        }
      }
    };
  }, [activeTab, fetchRemotePage]);

  // Carga instantánea de pestañas locales (Favoritos / Recientes)
  useEffect(() => {
    if (activeTab !== 'favorites' && activeTab !== 'recents') return;

    requestTokenRef.current += 1;
    isFetchingRef.current = false;
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }

    const q = debouncedName.trim().toLowerCase();
    const source = activeTab === 'favorites' ? favorites : recents;
    const filtered = source.filter(
      (s) =>
        !q ||
        s.name.toLowerCase().includes(q) ||
        s.tags.toLowerCase().includes(q) ||
        s.country.toLowerCase().includes(q)
    );

    setStations(filtered);
    setVisibleCount(RENDER_CHUNK);
    setHasMoreRemote(false);
    setLoading(false);
    setFetchingMore(false);
    setErrorMsg(null);
    radioEngine.setPlaylist(filtered);
  }, [activeTab, debouncedName, favorites, recents]);

  // Scroll infinito por bloques de 50
  useEffect(() => {
    const sentinel = sentinelRef.current;
    const root = scrollRef.current;
    if (!sentinel || !root) return;

    const io = new IntersectionObserver(
      (entries) => {
        if (!entries[0]?.isIntersecting) return;
        if (stations.length === 0) return;
        if (visibleCount < stations.length) {
          setVisibleCount((c) => Math.min(stations.length, c + RENDER_CHUNK));
        } else if (
          (activeTab === 'discover' || activeTab === 'mexico') &&
          hasMoreRemote &&
          !loading &&
          !fetchingMore
        ) {
          fetchRemotePage(false, apiOffset);
        }
      },
      { root, rootMargin: '150px' }
    );
    io.observe(sentinel);
    return () => io.disconnect();
  }, [
    activeTab,
    apiOffset,
    fetchRemotePage,
    fetchingMore,
    hasMoreRemote,
    loading,
    stations.length,
    visibleCount,
  ]);

  // Atajos de teclado seguros verificando event.target
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tagName = target?.tagName?.toLowerCase() || '';
      if (
        tagName === 'input' ||
        tagName === 'textarea' ||
        tagName === 'select' ||
        target?.isContentEditable
      ) {
        return;
      }

      const isFocusedControl =
        tagName === 'button' ||
        tagName === 'a' ||
        target?.getAttribute?.('role') === 'tab';

      if (e.code === 'Space') {
        if (isFocusedControl) return;
        e.preventDefault();
        const firstPlayable = stations.find(
          (s) => !(s.hls === 1 && !NATIVE_HLS_SUPPORTED)
        );
        radioEngine.togglePlay(firstPlayable);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        radioEngine.setVolume(Math.round((playback.volume + 0.05) * 100) / 100);
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        radioEngine.setVolume(Math.round((playback.volume - 0.05) * 100) / 100);
      } else if (e.key === 'ArrowRight') {
        if (isFocusedControl) return;
        e.preventDefault();
        radioEngine.next();
      } else if (e.key === 'ArrowLeft') {
        if (isFocusedControl) return;
        e.preventDefault();
        radioEngine.prev();
      } else if ((e.key === 'f' || e.key === 'F') && playback.station) {
        e.preventDefault();
        onToggleFavorite(playback.station);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onToggleFavorite, playback.station, playback.volume, stations]);

  const isFavUuid = (uuid?: string) =>
    Boolean(uuid && favorites.some((f) => f.stationuuid === uuid));

  const handleExportFavorites = () => {
    if (favorites.length === 0) {
      showToast('Aún no tienes favoritos para exportar.');
      return;
    }
    const payload = JSON.stringify(
      {
        app: 'OndaPulse',
        schemaVersion: 2,
        exportedAt: new Date().toISOString(),
        count: favorites.length,
        favorites,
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
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(`Exportados ${favorites.length} favoritos.`);
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    try {
      if (file.size > MAX_IMPORT_BYTES) {
        throw new Error('El archivo supera el límite máximo de 2 MB.');
      }
      const parsed = JSON.parse(await file.text());
      const raw = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray(parsed.favorites)
        ? parsed.favorites
        : null;
      if (!raw) {
        throw new Error('Estructura JSON no reconocida. Tus favoritos no se modificaron.');
      }

      const valid: RadioStation[] = [];
      for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        if (!item.stationuuid || !isSafeHttpUrl(item.url_resolved)) continue;
        const clean = normalizeStation(item as Record<string, unknown>);
        if (clean) valid.push(clean);
      }

      if (raw.length > 0 && valid.length === 0) {
        throw new Error('Ninguna entrada cumple stationuuid y url_resolved válida.');
      }

      const added = onImportFavorites(valid);
      showToast(
        added > 0
          ? `Importadas ${added} estaciones nuevas.`
          : 'Todas las estaciones válidas ya estaban en favoritos.'
      );
    } catch (err) {
      showToast(
        err instanceof Error
          ? err.message
          : 'JSON inválido. Tus favoritos actuales permanecen intactos.',
        'error'
      );
    }
  };

  const activeUuid = playback.station?.stationuuid || '';
  const isPlayingOrLoading =
    playback.status === 'playing' ||
    playback.status === 'loading' ||
    playback.status === 'retrying';

  const visibleStations = stations.slice(0, visibleCount);
  const currentIsFav = isFavUuid(playback.station?.stationuuid);
  const volumePct = Math.round((playback.muted ? 0 : playback.volume) * 100);

  return (
    <div
      className="relative w-full max-w-[400px] h-[600px] rounded-2xl overflow-hidden border border-white/10 bg-[#07080D] flex flex-col shadow-[0_24px_70px_-20px_rgba(0,0,0,0.85)]"
      style={{
        backgroundImage:
          'radial-gradient(ellipse 80% 45% at 15% -10%, rgba(34,211,238,0.12), transparent 65%), radial-gradient(ellipse 70% 40% at 90% 0%, rgba(168,85,247,0.11), transparent 65%)',
      }}
      aria-label="Vista previa interactiva del popup OndaPulse v2 (400×600)"
    >
      {/* Encabezado con icon.svg */}
      <div className="flex items-center justify-between px-3 py-2.5 border-b border-white/[0.08] shrink-0">
        <div className="flex items-center gap-2">
          <img
            src="/extension/icon.svg"
            alt="OndaPulse"
            width={22}
            height={22}
            className="rounded-[5px]"
          />
          <span className="font-display text-[15px] font-bold tracking-tight text-slate-100">
            OndaPulse
          </span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => {
              const next = visualizerStyle === 'bars' ? 'curve' : 'bars';
              setVisualizerStyle(next);
              showToast(
                next === 'bars'
                  ? 'Ecualizador: Barras neón'
                  : 'Ecualizador: Curva espectral'
              );
            }}
            className="w-7 h-7 rounded-md inline-flex items-center justify-center text-slate-400 hover:text-slate-100 hover:bg-white/[0.07] transition-colors"
            title="Alternar estilo del ecualizador"
            aria-label="Alternar estilo del ecualizador"
          >
            <Activity className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={handleExportFavorites}
            className="w-7 h-7 rounded-md inline-flex items-center justify-center text-slate-400 hover:text-slate-100 hover:bg-white/[0.07] transition-colors"
            title="Exportar favoritos en JSON"
            aria-label="Exportar favoritos en JSON"
          >
            <Download className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => importInputRef.current?.click()}
            className="w-7 h-7 rounded-md inline-flex items-center justify-center text-slate-400 hover:text-slate-100 hover:bg-white/[0.07] transition-colors"
            title="Importar favoritos desde JSON"
            aria-label="Importar favoritos desde JSON"
          >
            <Upload className="w-4 h-4" />
          </button>
          <input
            ref={importInputRef}
            type="file"
            accept=".json,application/json"
            onChange={handleImportFile}
            className="hidden"
          />
        </div>
      </div>

      {/* Reproductor + Ecualizador */}
      <section className="mx-2.5 mt-2.5 mb-2 p-2.5 rounded-[14px] bg-[#10131F]/85 backdrop-blur-md border border-white/[0.08] shrink-0">
        <div className="flex items-center gap-2.5">
          <StationAvatar
            name={playback.station?.name || 'OP'}
            favicon={playback.station?.favicon}
            size="md"
          />
          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-1.5">
              <h2 className="font-display text-[13.5px] font-semibold text-slate-100 truncate">
                {playback.station?.name || 'Selecciona una estación'}
              </h2>
              <button
                type="button"
                disabled={!playback.station}
                onClick={() => playback.station && onToggleFavorite(playback.station)}
                aria-pressed={currentIsFav}
                aria-label={
                  currentIsFav
                    ? 'Quitar estación actual de favoritos'
                    : 'Guardar estación actual en favoritos'
                }
                title="Favorito (F)"
                className={`w-7 h-7 rounded-md inline-flex items-center justify-center shrink-0 transition-transform active:scale-90 disabled:opacity-35 ${
                  currentIsFav
                    ? 'text-lime-400'
                    : 'text-slate-500 hover:text-lime-400'
                }`}
              >
                <Star className="w-4 h-4" fill={currentIsFav ? 'currentColor' : 'none'} />
              </button>
            </div>

            <p className="text-[11px] text-slate-400 truncate tabular-nums">
              {playback.station
                ? formatStationMeta(playback.station) || 'Radio por internet'
                : 'Explora miles de radios gratuitas en vivo'}
            </p>

            <div className="flex items-center gap-2 mt-0.5 min-h-[17px]">
              <span
                role="status"
                aria-live="polite"
                aria-atomic="true"
                className={`text-[11px] font-medium truncate ${
                  playback.status === 'playing'
                    ? 'text-lime-400'
                    : playback.status === 'loading' || playback.status === 'retrying'
                    ? 'text-cyan-400'
                    : playback.status === 'error'
                    ? 'text-red-400'
                    : 'text-slate-400'
                }`}
              >
                {playback.status === 'playing'
                  ? 'En vivo'
                  : playback.status === 'loading'
                  ? 'Conectando…'
                  : playback.status === 'retrying'
                  ? `Reconectando (${playback.retryAttempt}/${playback.maxRetries})…`
                  : playback.status === 'paused'
                  ? 'Pausado'
                  : playback.status === 'error'
                  ? playback.errorMessage || 'Error de reproducción.'
                  : playback.station
                  ? 'Listo para reproducir'
                  : 'Listo'}
              </span>

              {playback.status === 'error' && (
                <button
                  type="button"
                  onClick={() => radioEngine.next()}
                  className="text-[11px] font-semibold text-cyan-400 hover:text-lime-400 underline underline-offset-2 shrink-0"
                >
                  Siguiente
                </button>
              )}
            </div>
          </div>
        </div>

        <div className="my-2">
          <EqualizerCanvas
            status={playback.status}
            volume={playback.volume}
            muted={playback.muted}
            styleMode={visualizerStyle}
          />
        </div>

        <div className="flex items-center justify-between gap-1.5">
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              onClick={() => radioEngine.prev()}
              aria-label="Estación anterior"
              title="Anterior (←)"
              className="w-7 h-7 rounded-md inline-flex items-center justify-center text-slate-400 hover:text-slate-100 hover:bg-white/[0.08]"
            >
              <SkipBack className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={() => {
                const firstPlayable = stations.find(
                  (s) => !(s.hls === 1 && !NATIVE_HLS_SUPPORTED)
                );
                radioEngine.togglePlay(firstPlayable);
              }}
              aria-label={isPlayingOrLoading ? 'Pausar (Espacio)' : 'Reproducir (Espacio)'}
              title="Reproducir / Pausar (Espacio)"
              className="w-9 h-9 rounded-full inline-flex items-center justify-center text-[#05070D] transition-transform hover:scale-105 active:scale-95"
              style={{
                background:
                  'linear-gradient(110deg, #22D3EE 0%, #A855F7 55%, #A3E635 100%)',
              }}
            >
              {isPlayingOrLoading ? (
                <Pause className="w-4 h-4 fill-current" />
              ) : (
                <Play className="w-4 h-4 fill-current ml-0.5" />
              )}
            </button>

            <button
              type="button"
              onClick={() => radioEngine.stop()}
              aria-label="Detener reproducción"
              title="Detener"
              className="w-7 h-7 rounded-md inline-flex items-center justify-center text-slate-400 hover:text-slate-100 hover:bg-white/[0.08]"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
            </button>

            <button
              type="button"
              onClick={() => radioEngine.next()}
              aria-label="Estación siguiente"
              title="Siguiente (→)"
              className="w-7 h-7 rounded-md inline-flex items-center justify-center text-slate-400 hover:text-slate-100 hover:bg-white/[0.08]"
            >
              <SkipForward className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={() => radioEngine.shuffle(stations)}
              aria-label="Radio aleatoria"
              title="Radio aleatoria (order=random)"
              className="w-7 h-7 rounded-md inline-flex items-center justify-center text-slate-400 hover:text-slate-100 hover:bg-white/[0.08]"
            >
              <Shuffle className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => radioEngine.toggleMute()}
              aria-label={playback.muted ? 'Activar sonido' : 'Silenciar'}
              className="w-7 h-7 rounded-md inline-flex items-center justify-center text-slate-400 hover:text-slate-100 hover:bg-white/[0.08]"
            >
              {playback.muted || playback.volume === 0 ? (
                <VolumeX className="w-4 h-4" />
              ) : (
                <Volume2 className="w-4 h-4" />
              )}
            </button>
            <input
              type="range"
              min={0}
              max={100}
              value={Math.round(playback.volume * 100)}
              onChange={(e) => radioEngine.setVolume(Number(e.target.value) / 100)}
              aria-label="Volumen"
              className="op-range w-[68px]"
            />
            <span className="font-mono text-[11px] tabular-nums text-slate-400 w-8 text-right">
              {volumePct}%
            </span>
          </div>
        </div>
      </section>

      {/* Pestañas */}
      <nav
        className="grid grid-cols-4 gap-1 px-2.5 pb-2 border-b border-white/[0.08] shrink-0"
        role="tablist"
        aria-label="Secciones de estaciones"
      >
        {(
          [
            { id: 'discover', label: 'Descubrir' },
            { id: 'mexico', label: 'México' },
            { id: 'favorites', label: 'Favoritos', count: favorites.length },
            { id: 'recents', label: 'Recientes' },
          ] as Array<{ id: PopupTab; label: string; count?: number }>
        ).map((tab) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setActiveTab(tab.id)}
              className={`py-1.5 px-1 rounded-md text-[12px] whitespace-nowrap inline-flex items-center justify-center gap-1 transition-colors ${
                active
                  ? 'bg-cyan-400/15 text-slate-100 font-semibold'
                  : 'text-slate-400 hover:text-slate-100 hover:bg-white/[0.05] font-medium'
              }`}
            >
              <span>{tab.label}</span>
              {typeof tab.count === 'number' && (
                <span className="font-mono text-[10.5px] tabular-nums text-cyan-400">
                  {tab.count}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      {/* Buscador y filtros */}
      <div className="px-2.5 py-2 border-b border-white/[0.08] shrink-0">
        <div className="flex gap-1.5">
          <div className="relative flex-1 min-w-0">
            <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Buscar estación por nombre…"
              aria-label="Buscar estación por nombre"
              className="w-full h-8 pl-8 pr-2 rounded-md bg-white/[0.04] border border-white/[0.08] text-[12.5px] text-slate-100 placeholder:text-slate-500 focus:border-cyan-400 focus:outline-none"
            />
          </div>

          {(activeTab === 'discover' || activeTab === 'mexico') && (
            <button
              type="button"
              onClick={handleToggleFilters}
              aria-expanded={filtersOpen}
              className={`h-8 px-2.5 rounded-md border text-[12px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors ${
                filtersOpen
                  ? 'border-cyan-400/50 bg-cyan-400/10 text-slate-100'
                  : 'border-white/[0.08] bg-white/[0.04] text-slate-400 hover:text-slate-100'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              Filtros
            </button>
          )}
        </div>

        {filtersOpen && (activeTab === 'discover' || activeTab === 'mexico') && (
          <div className="grid grid-cols-2 gap-1.5 mt-2">
            <label className="flex flex-col gap-0.5 text-[11px] text-slate-400">
              <span>País</span>
              <select
                value={activeTab === 'mexico' ? 'MX' : countrycode}
                disabled={activeTab === 'mexico'}
                onChange={(e) => setCountrycode(e.target.value)}
                className="h-7 px-1.5 rounded-md bg-[#0E111B] border border-white/[0.08] text-[11.5px] text-slate-100 disabled:opacity-50"
              >
                <option value="">Todos los países</option>
                {facets.countries.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.name} ({c.count})
                  </option>
                ))}
              </select>
            </label>

            <label className="flex flex-col gap-0.5 text-[11px] text-slate-400">
              <span>Género</span>
              <select
                value={tag}
                onChange={(e) => setTag(e.target.value)}
                className="h-7 px-1.5 rounded-md bg-[#0E111B] border border-white/[0.08] text-[11.5px] text-slate-100"
              >
                <option value="">Todos los géneros</option>
                {facets.tags.map((t) => (
                  <option key={t.name} value={t.name}>
                    {t.name} ({t.count})
                  </option>
                ))}
              </select>
            </label>

            <label className="flex flex-col gap-0.5 text-[11px] text-slate-400">
              <span>Idioma</span>
              <select
                value={language}
                onChange={(e) => setLanguage(e.target.value)}
                className="h-7 px-1.5 rounded-md bg-[#0E111B] border border-white/[0.08] text-[11.5px] text-slate-100"
              >
                <option value="">Todos los idiomas</option>
                {facets.languages.map((l) => (
                  <option key={l.name} value={l.name}>
                    {l.name} ({l.count})
                  </option>
                ))}
              </select>
            </label>

            <label className="flex flex-col gap-0.5 text-[11px] text-slate-400">
              <span>Ordenar</span>
              <select
                value={order}
                onChange={(e) => setOrder(e.target.value)}
                className="h-7 px-1.5 rounded-md bg-[#0E111B] border border-white/[0.08] text-[11.5px] text-slate-100"
              >
                <option value="clickcount">Popularidad</option>
                <option value="votes">Más votadas</option>
                <option value="bitrate">Mayor bitrate</option>
                <option value="name">Nombre (A–Z)</option>
              </select>
            </label>

            <label className="col-span-2 flex items-center gap-2 pt-1.5 mt-0.5 border-t border-white/[0.06] text-[11px] text-slate-400 cursor-pointer">
              <input
                type="checkbox"
                checked={includeHttp}
                onChange={(e) => onToggleIncludeHttp(e.target.checked)}
                className="accent-cyan-400 cursor-pointer"
              />
              <span>Incluir estaciones sin HTTPS (pueden ser bloqueadas por Chrome)</span>
            </label>
          </div>
        )}
      </div>

      {/* Subbarra */}
      {(activeTab === 'mexico' || (activeTab === 'recents' && recents.length > 0)) && (
        <div className="flex items-center justify-between px-3 py-1.5 border-b border-white/[0.07] text-[11px] text-slate-400 shrink-0">
          <span>
            {activeTab === 'mexico'
              ? 'Catálogo en vivo de México (Radio Browser · MX)'
              : `${recents.length} estaciones recientes`}
          </span>
          {activeTab === 'recents' && (
            <button
              type="button"
              onClick={() => {
                onClearRecents();
                showToast('Historial reciente eliminado.');
              }}
              className="text-cyan-400 hover:text-cyan-300 underline underline-offset-2"
            >
              Limpiar historial
            </button>
          )}
        </div>
      )}

      {/* Lista de estaciones */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto overflow-x-hidden op-scroll px-2 py-1.5">
        {loading ? (
          <div className="space-y-1.5 p-1" aria-label="Cargando estaciones">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="h-[52px] rounded-lg bg-white/[0.04] animate-pulse" />
            ))}
          </div>
        ) : errorMsg ? (
          <div className="px-4 py-8 text-center">
            <p className="text-[13px] font-semibold text-slate-100">
              No se pudo cargar el catálogo
            </p>
            <p className="text-[12px] text-slate-400 mt-1">{errorMsg}</p>
            <button
              type="button"
              onClick={() => fetchRemotePage(true, 0)}
              className="mt-3 px-3.5 py-1.5 rounded-md bg-cyan-400/15 text-cyan-300 text-[12px] font-semibold hover:bg-cyan-400/25"
            >
              Reintentar
            </button>
          </div>
        ) : visibleStations.length === 0 ? (
          <div className="px-4 py-8 text-center">
            <p className="text-[13px] font-semibold text-slate-100">
              {activeTab === 'favorites'
                ? 'Aún no tienes favoritos'
                : activeTab === 'recents'
                ? 'Sin historial reciente'
                : 'Sin resultados para estos filtros'}
            </p>
            <p className="text-[12px] text-slate-400 mt-1">
              {activeTab === 'favorites'
                ? 'Marca cualquier estación con la estrella o pulsa F mientras escuchas.'
                : activeTab === 'recents'
                ? 'Aquí se guardan hasta las últimas 30 estaciones reproducidas.'
                : 'Prueba otro término o cambia los filtros.'}
            </p>
          </div>
        ) : (
          <ul className="space-y-0.5" role="list">
            {visibleStations.map((station) => {
              const isActive = Boolean(activeUuid && activeUuid === station.stationuuid);
              const starred = isFavUuid(station.stationuuid);
              const hlsUnsupported = station.hls === 1 && !NATIVE_HLS_SUPPORTED;
              const tagsLine = station.tags
                .split(',')
                .map((t) => t.trim())
                .filter(Boolean)
                .slice(0, 3)
                .join(' · ');

              return (
                <li
                  key={station.stationuuid}
                  className={`flex items-center gap-2 p-2 rounded-[10px] border transition-colors ${
                    isActive
                      ? 'bg-cyan-400/10 border-cyan-400/30'
                      : 'border-transparent hover:bg-white/[0.045]'
                  } ${hlsUnsupported ? 'opacity-55' : ''}`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      if (hlsUnsupported) {
                        showToast(
                          'Formato HLS (.m3u8) no soportado en esta versión.',
                          'error'
                        );
                      }
                      radioEngine.play(station, stations);
                    }}
                    className="flex items-center gap-2.5 flex-1 min-w-0 text-left"
                    aria-label={
                      hlsUnsupported
                        ? `${station.name} — formato HLS no soportado en esta versión`
                        : `Reproducir ${station.name}`
                    }
                  >
                    <StationAvatar name={station.name} favicon={station.favicon} />
                    <div className="min-w-0 flex-1">
                      <span
                        className={`block text-[12.5px] font-semibold truncate ${
                          isActive ? 'text-cyan-300' : 'text-slate-100'
                        }`}
                      >
                        {station.name}
                      </span>
                      <span className="block text-[11px] text-slate-400 truncate tabular-nums">
                        {formatStationMeta(station) || 'Transmisión en vivo'}
                      </span>
                      {hlsUnsupported ? (
                        <span className="block text-[10.5px] text-amber-400 truncate">
                          HLS · formato no soportado en esta versión
                        </span>
                      ) : (
                        tagsLine && (
                          <span className="block text-[10.5px] text-slate-500 truncate">
                            {tagsLine}
                          </span>
                        )
                      )}
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      onToggleFavorite(station);
                      showToast(
                        starred ? 'Eliminada de Favoritos' : 'Añadida a Favoritos'
                      );
                    }}
                    aria-pressed={starred}
                    aria-label={
                      starred
                        ? `Quitar ${station.name} de favoritos`
                        : `Guardar ${station.name} en favoritos`
                    }
                    className={`w-7 h-7 rounded-md inline-flex items-center justify-center shrink-0 transition-transform active:scale-90 ${
                      starred
                        ? 'text-lime-400'
                        : 'text-slate-500 hover:text-lime-400'
                    }`}
                  >
                    <Star className="w-4 h-4" fill={starred ? 'currentColor' : 'none'} />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <div ref={sentinelRef} className="h-4" aria-hidden="true" />
      </div>

      {/* Pie discreto */}
      <div className="flex items-center justify-center gap-1.5 py-1.5 px-2 border-t border-white/[0.08] text-[10.5px] text-slate-500 shrink-0">
        <span>Espacio: Play</span>
        <span aria-hidden="true">·</span>
        <span>↑↓ Vol</span>
        <span aria-hidden="true">·</span>
        <span>←→ Cambiar</span>
        <span aria-hidden="true">·</span>
        <span>F: Fav</span>
      </div>

      {toast && (
        <div
          role="status"
          aria-live="polite"
          className={`absolute left-2.5 right-2.5 bottom-8 px-3 py-2 rounded-lg text-[11.5px] text-center border bg-[#131826] ${
            toast.tone === 'error'
              ? 'border-red-400/50 text-red-200'
              : 'border-cyan-400/35 text-slate-100'
          }`}
        >
          {toast.text}
        </div>
      )}
    </div>
  );
}
