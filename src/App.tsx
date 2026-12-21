import {
  Download,
  ExternalLink,
  Pause,
  Play,
  Radio,
  Volume2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { ExtensionPopupLive } from './components/ExtensionPopupLive';
import { FileExplorerView } from './components/FileExplorerView';
import { InstallGuideView } from './components/InstallGuideView';
import { downloadExtensionZip } from './lib/extensionManifest';
import { formatStationMeta, searchStations } from './lib/radioApi';
import { NATIVE_HLS_SUPPORTED, radioEngine } from './lib/webAudioEngine';
import type { PlaybackState, RadioStation } from './types/radio';

type StudioView = 'live' | 'files' | 'install';

const LS_FAVS = 'ondapulse_favorites_v2';
const LS_RECENTS = 'ondapulse_recents_v2';
const LS_LAST = 'ondapulse_last_station_v2';
const LS_PREFS = 'ondapulse_prefs_v2';

function readJsonStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export default function App() {
  const [view, setView] = useState<StudioView>('live');
  const [popupOpen, setPopupOpen] = useState(true);
  const [zipBusy, setZipBusy] = useState(false);
  const [zipError, setZipError] = useState<string | null>(null);

  const [favorites, setFavorites] = useState<RadioStation[]>(() =>
    readJsonStorage<RadioStation[]>(LS_FAVS, [])
  );
  const [recents, setRecents] = useState<RadioStation[]>(() =>
    readJsonStorage<RadioStation[]>(LS_RECENTS, [])
  );
  const [includeHttp, setIncludeHttp] = useState<boolean>(
    () => readJsonStorage<{ includeHttp?: boolean }>(LS_PREFS, {}).includeHttp ?? false
  );
  const [playback, setPlayback] = useState<PlaybackState>(() =>
    radioEngine.getState()
  );

  // Estaciones de México en vivo desde Radio Browser (cero URLs hardcodeadas)
  const [liveMxStations, setLiveMxStations] = useState<RadioStation[]>([]);
  const [mxLoading, setMxLoading] = useState(true);
  const [mxError, setMxError] = useState<string | null>(null);

  useEffect(() => {
    const savedLast = readJsonStorage<RadioStation | null>(LS_LAST, null);
    const savedPrefs = readJsonStorage<{
      volume?: number;
      muted?: boolean;
      includeHttp?: boolean;
    }>(LS_PREFS, {});

    radioEngine.hydrate({
      station: savedLast,
      volume: typeof savedPrefs.volume === 'number' ? savedPrefs.volume : 0.8,
      muted: Boolean(savedPrefs.muted),
      includeHttp: Boolean(savedPrefs.includeHttp),
    });

    const unsubState = radioEngine.subscribe((next) => {
      setPlayback(next);
      try {
        const curPrefs = readJsonStorage<Record<string, unknown>>(LS_PREFS, {});
        localStorage.setItem(
          LS_PREFS,
          JSON.stringify({ ...curPrefs, volume: next.volume, muted: next.muted })
        );
        if (next.station) {
          localStorage.setItem(LS_LAST, JSON.stringify(next.station));
        }
      } catch {
        // Ignorar
      }
    });

    const unsubPlaying = radioEngine.onStationPlaying((station) => {
      setRecents((prev) => {
        const updated = [
          { ...station, savedAt: Date.now() },
          ...prev.filter((s) => s.stationuuid !== station.stationuuid),
        ].slice(0, 30);
        try {
          localStorage.setItem(LS_RECENTS, JSON.stringify(updated));
        } catch {
          // Ignorar
        }
        return updated;
      });
    });

    return () => {
      unsubState();
      unsubPlaying();
    };
  }, []);

  // Consultar México en vivo desde la API (order=clickcount, is_https=true)
  useEffect(() => {
    const ctrl = new AbortController();
    setMxLoading(true);
    setMxError(null);

    searchStations(
      {
        countrycode: 'MX',
        order: 'clickcount',
        includeHttp: false,
        offset: 0,
        limit: 12,
      },
      ctrl.signal
    )
      .then((list) => {
        if (ctrl.signal.aborted) return;
        const playable = list.filter((s) => !(s.hls === 1 && !NATIVE_HLS_SUPPORTED));
        setLiveMxStations(playable.slice(0, 6));
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        setMxError(
          err instanceof Error
            ? err.message
            : 'No se pudo consultar Radio Browser para México.'
        );
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setMxLoading(false);
      });

    return () => ctrl.abort();
  }, []);

  const handleToggleIncludeHttp = useCallback((value: boolean) => {
    setIncludeHttp(value);
    radioEngine.setIncludeHttp(value);
    try {
      const curPrefs = readJsonStorage<Record<string, unknown>>(LS_PREFS, {});
      localStorage.setItem(LS_PREFS, JSON.stringify({ ...curPrefs, includeHttp: value }));
    } catch {
      // Ignorar
    }
  }, []);

  const handleToggleFavorite = useCallback((station: RadioStation) => {
    setFavorites((prev) => {
      const exists = prev.some((s) => s.stationuuid === station.stationuuid);
      const next = exists
        ? prev.filter((s) => s.stationuuid !== station.stationuuid)
        : [{ ...station, savedAt: Date.now() }, ...prev].slice(0, 500);
      try {
        localStorage.setItem(LS_FAVS, JSON.stringify(next));
      } catch {
        // Ignorar
      }
      return next;
    });
  }, []);

  const handleImportFavorites = useCallback((incoming: RadioStation[]): number => {
    let addedCount = 0;
    setFavorites((prev) => {
      const seen = new Set(prev.map((s) => s.stationuuid));
      const fresh: RadioStation[] = [];
      for (const item of incoming) {
        if (!item.stationuuid || seen.has(item.stationuuid)) continue;
        seen.add(item.stationuuid);
        fresh.push({ ...item, savedAt: Date.now() });
      }
      addedCount = fresh.length;
      const merged = [...fresh, ...prev].slice(0, 500);
      try {
        localStorage.setItem(LS_FAVS, JSON.stringify(merged));
      } catch {
        // Ignorar
      }
      return merged;
    });
    return addedCount;
  }, []);

  const handleClearRecents = useCallback(() => {
    setRecents([]);
    try {
      localStorage.setItem(LS_RECENTS, '[]');
    } catch {
      // Ignorar
    }
  }, []);

  const handleDownloadZip = async () => {
    if (zipBusy) return;
    setZipBusy(true);
    setZipError(null);
    try {
      await downloadExtensionZip();
    } catch (err) {
      setZipError(
        err instanceof Error ? err.message : 'No se pudo generar el archivo ZIP.'
      );
    } finally {
      setZipBusy(false);
    }
  };

  const activeUuid = playback.station?.stationuuid || '';

  return (
    <div className="min-h-screen bg-[#07080D] text-[#F1F5F9] flex flex-col">
      {/* Barra superior: contrato estricto de 3 zonas */}
      <header className="sticky top-0 z-30 border-b border-white/[0.08] bg-[#07080D]/90 backdrop-blur-md">
        <div className="max-w-[1320px] mx-auto px-6 h-16 flex items-center justify-between gap-8">
          <a
            href="#top"
            onClick={(e) => {
              e.preventDefault();
              setView('live');
            }}
            className="font-display text-lg font-bold tracking-tight text-slate-100 whitespace-nowrap shrink-0 flex items-center gap-2.5"
          >
            <img
              src="/extension/icon.svg"
              alt=""
              width={24}
              height={24}
              className="rounded-md"
            />
            OndaPulse
          </a>

          <nav
            className="flex items-center gap-7 text-sm font-medium text-slate-400"
            aria-label="Navegación principal"
          >
            {(
              [
                { id: 'live', label: 'Reproductor en vivo' },
                { id: 'files', label: 'Archivos MV3' },
                { id: 'install', label: 'Instalación y pruebas' },
              ] as Array<{ id: StudioView; label: string }>
            ).map((item) => {
              const active = view === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setView(item.id)}
                  className={`py-1 whitespace-nowrap shrink-0 border-b-2 transition-colors ${
                    active
                      ? 'text-slate-100 border-cyan-400'
                      : 'border-transparent hover:text-slate-100 hover:border-white/25'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </nav>

          <div className="shrink-0">
            <button
              type="button"
              onClick={handleDownloadZip}
              disabled={zipBusy}
              className="px-4 py-2 rounded-lg text-xs font-semibold text-[#05070D] whitespace-nowrap shrink-0 inline-flex items-center gap-2 transition-transform hover:scale-[1.02] active:scale-[0.98] disabled:opacity-60"
              style={{
                background:
                  'linear-gradient(110deg, #22D3EE 0%, #A855F7 55%, #A3E635 100%)',
              }}
            >
              <Download className="w-3.5 h-3.5" />
              {zipBusy ? 'Empaquetando…' : 'Descargar extensión (.zip)'}
            </button>
          </div>
        </div>
      </header>

      {zipError && (
        <div className="max-w-[1320px] w-full mx-auto px-6 pt-4">
          <div className="px-4 py-2.5 rounded-lg border border-red-400/40 bg-red-950/30 text-xs text-red-200 flex items-center justify-between">
            <span>{zipError}</span>
            <button
              type="button"
              onClick={() => setZipError(null)}
              aria-label="Cerrar aviso"
              className="text-red-300 hover:text-white"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      <main id="top" className="flex-1 max-w-[1320px] w-full mx-auto px-6 py-8">
        {view === 'live' && (
          <div className="grid grid-cols-1 lg:grid-cols-[416px_1fr] gap-10 items-start">
            {/* Popup real 400×600 + simulador de cierre */}
            <div className="flex flex-col items-center lg:items-start gap-4">
              <div className="w-full max-w-[400px] px-3.5 py-2 rounded-xl border border-white/[0.08] bg-[#0E111B] flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 text-xs text-slate-400 min-w-0">
                  <span className="truncate">Barra de Chrome</span>
                  <span aria-hidden="true">·</span>
                  <span className="text-slate-300 truncate">
                    {popupOpen ? 'Popup abierto' : 'Popup cerrado'}
                  </span>
                </div>

                <button
                  type="button"
                  onClick={() => setPopupOpen((v) => !v)}
                  className="inline-flex items-center gap-2 px-2.5 py-1 rounded-md border border-white/10 bg-white/[0.04] hover:bg-white/[0.08] text-xs font-medium text-slate-200 whitespace-nowrap shrink-0 transition-colors"
                >
                  <img
                    src="/extension/icon.svg"
                    alt=""
                    width={16}
                    height={16}
                    className="rounded-[3px]"
                  />
                  <span>{popupOpen ? 'Simular cierre' : 'Abrir popup'}</span>
                  {playback.status === 'playing' && (
                    <span className="font-mono text-[10px] px-1 rounded bg-cyan-600 text-white">
                      ▶
                    </span>
                  )}
                </button>
              </div>

              {popupOpen ? (
                <ExtensionPopupLive
                  playback={playback}
                  favorites={favorites}
                  recents={recents}
                  includeHttp={includeHttp}
                  onToggleIncludeHttp={handleToggleIncludeHttp}
                  onToggleFavorite={handleToggleFavorite}
                  onImportFavorites={handleImportFavorites}
                  onClearRecents={handleClearRecents}
                />
              ) : (
                <div className="w-full max-w-[400px] h-[600px] rounded-2xl border border-dashed border-white/15 bg-[#0A0D16] flex flex-col items-center justify-center p-8 text-center">
                  <Radio className="w-9 h-9 text-cyan-400 mb-4" />
                  <h2 className="font-display text-lg font-semibold text-slate-100">
                    Popup cerrado
                  </h2>
                  <p className="text-sm text-slate-400 mt-2 max-w-xs leading-relaxed">
                    {playback.status === 'playing' && playback.station
                      ? `«${playback.station.name}» sigue sonando en segundo plano, igual que con chrome.offscreen en Manifest V3.`
                      : 'En Chrome, el documento offscreen mantiene el audio vivo al cerrar esta ventana y se recrea automáticamente tras 30 s de pausa.'}
                  </p>

                  {playback.station && (
                    <div className="mt-6 flex items-center gap-3 text-xs text-slate-300">
                      <Volume2 className="w-4 h-4 text-cyan-400" />
                      <span className="truncate max-w-[190px]">
                        {playback.station.name}
                      </span>
                      <button
                        type="button"
                        onClick={() => radioEngine.togglePlay()}
                        className="px-2.5 py-1 rounded-md border border-white/15 bg-white/[0.05] hover:bg-white/[0.1] inline-flex items-center gap-1"
                      >
                        {playback.status === 'playing' ? (
                          <>
                            <Pause className="w-3 h-3" /> Pausar
                          </>
                        ) : (
                          <>
                            <Play className="w-3 h-3" /> Reproducir
                          </>
                        )}
                      </button>
                    </div>
                  )}

                  <button
                    type="button"
                    onClick={() => setPopupOpen(true)}
                    className="mt-8 px-4 py-2 rounded-lg bg-cyan-400/15 text-cyan-300 text-xs font-semibold hover:bg-cyan-400/25 transition-colors"
                  >
                    Reabrir popup de OndaPulse
                  </button>
                </div>
              )}
            </div>

            {/* Columna derecha: México en vivo (API real) + Arquitectura de 3 contextos */}
            <div className="space-y-10 min-w-0">
              <section>
                <h1 className="font-display text-3xl sm:text-4xl font-bold tracking-tight text-slate-50 [text-wrap:balance]">
                  Extensión de Chrome para radio por internet (Manifest V3)
                </h1>
                <p className="text-[15px] text-slate-400 mt-3 max-w-2xl leading-relaxed">
                  Construida en tres contextos separados (<span className="font-mono text-slate-200">popup</span>, <span className="font-mono text-slate-200">background</span> y <span className="font-mono text-slate-200">offscreen</span>), sin URLs hardcodeadas, sin código remoto y lista para cargar sin empaquetar en <span className="font-mono text-slate-200">chrome://extensions</span>.
                </p>

                <div className="mt-5 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-slate-400">
                  <span>Permisos: storage + offscreen</span>
                  <span aria-hidden="true">·</span>
                  <span>Host: solo *.api.radio-browser.info</span>
                  <span aria-hidden="true">·</span>
                  <span>HTTPS por defecto</span>
                  <span aria-hidden="true">·</span>
                  <span>Ecualizador anti-CORS</span>
                </div>
              </section>

              {/* México en vivo directamente desde Radio Browser */}
              <section className="border-t border-white/[0.08] pt-7">
                <div className="flex items-baseline justify-between gap-4">
                  <div>
                    <h2 className="font-display text-lg font-semibold text-slate-100">
                      Más populares en México (en vivo desde Radio Browser)
                    </h2>
                    <p className="text-xs text-slate-400 mt-0.5">
                      Consultadas en tiempo real con <span className="font-mono text-slate-300">countrycode=MX&amp;order=clickcount&amp;is_https=true</span>. Sin URLs inventadas ni fijas.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setView('files')}
                    className="text-xs font-medium text-cyan-400 hover:text-cyan-300 inline-flex items-center gap-1 whitespace-nowrap shrink-0"
                  >
                    Inspeccionar archivos
                    <ExternalLink className="w-3 h-3" />
                  </button>
                </div>

                <div className="mt-4 divide-y divide-white/[0.06] border-t border-b border-white/[0.08]">
                  {mxLoading ? (
                    <div className="py-4 space-y-2.5">
                      {Array.from({ length: 5 }).map((_, i) => (
                        <div
                          key={i}
                          className="h-11 rounded-lg bg-white/[0.04] animate-pulse"
                        />
                      ))}
                    </div>
                  ) : mxError ? (
                    <p className="py-5 text-xs text-slate-400">{mxError}</p>
                  ) : liveMxStations.length === 0 ? (
                    <p className="py-5 text-xs text-slate-400">
                      No se recibieron estaciones HTTPS de México en este momento.
                    </p>
                  ) : (
                    liveMxStations.map((station) => {
                      const isCurrent = activeUuid === station.stationuuid;
                      const isPlaying = isCurrent && playback.status === 'playing';
                      return (
                        <div
                          key={station.stationuuid}
                          className="py-3 flex items-center justify-between gap-4"
                        >
                          <div className="min-w-0">
                            <span
                              className={`block text-sm font-medium truncate ${
                                isCurrent ? 'text-cyan-300' : 'text-slate-100'
                              }`}
                            >
                              {station.name}
                            </span>
                            <p className="text-xs text-slate-400 mt-0.5 truncate tabular-nums">
                              {formatStationMeta(station)}
                            </p>
                          </div>

                          <button
                            type="button"
                            onClick={() =>
                              isPlaying
                                ? radioEngine.pause()
                                : radioEngine.play(station, liveMxStations)
                            }
                            className={`px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 border transition-colors ${
                              isPlaying
                                ? 'border-lime-400/40 bg-lime-400/12 text-lime-300'
                                : 'border-white/10 bg-white/[0.04] hover:bg-white/[0.09] text-slate-200'
                            }`}
                          >
                            {isPlaying ? (
                              <>
                                <Pause className="w-3.5 h-3.5" /> Pausar
                              </>
                            ) : (
                              <>
                                <Play className="w-3.5 h-3.5" /> Escuchar
                              </>
                            )}
                          </button>
                        </div>
                      );
                    })
                  )}
                </div>
              </section>

              {/* Arquitectura estricta de 3 contextos */}
              <section className="border-t border-white/[0.08] pt-7">
                <h2 className="font-display text-lg font-semibold text-slate-100">
                  Arquitectura de 3 contextos (Manifest V3)
                </h2>
                <div className="mt-4 overflow-x-auto">
                  <table className="w-full text-left text-[13px] border-collapse">
                    <thead>
                      <tr className="border-b border-white/[0.08] text-xs text-slate-400">
                        <th className="py-2.5 pr-4 font-medium">Contexto</th>
                        <th className="py-2.5 pr-4 font-medium">Responsabilidad fija</th>
                        <th className="py-2.5 font-medium text-right">Comunicación</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/[0.06] text-slate-300">
                      <tr>
                        <td className="py-3 pr-4 font-mono text-xs text-cyan-300 whitespace-nowrap">
                          popup.js
                        </td>
                        <td className="py-3 pr-4 text-slate-400">
                          Solo UI (400×600), canvas de espectro interpolado, debounce 300 ms y renderizado XSS-seguro
                        </td>
                        <td className="py-3 text-right font-mono text-xs text-slate-400 whitespace-nowrap">
                          runtime.connect
                        </td>
                      </tr>
                      <tr>
                        <td className="py-3 pr-4 font-mono text-xs text-cyan-300 whitespace-nowrap">
                          background.js
                        </td>
                        <td className="py-3 pr-4 text-slate-400">
                          Única fuente de verdad, único acceso a chrome.storage.local, recuperación tras dormir y ciclo offscreen
                        </td>
                        <td className="py-3 text-right font-mono text-xs text-slate-400 whitespace-nowrap">
                          storage · offscreen
                        </td>
                      </tr>
                      <tr>
                        <td className="py-3 pr-4 font-mono text-xs text-cyan-300 whitespace-nowrap">
                          offscreen.js
                        </td>
                        <td className="py-3 pr-4 text-slate-400">
                          Audio directo + elemento separado analizado descartable, Media Session API y envío ≤30 fps solo con popup abierto
                        </td>
                        <td className="py-3 text-right font-mono text-xs text-slate-400 whitespace-nowrap">
                          solo chrome.runtime
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </section>
            </div>
          </div>
        )}

        {view === 'files' && <FileExplorerView />}
        {view === 'install' && <InstallGuideView />}
      </main>
    </div>
  );
}
