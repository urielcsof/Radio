import type { ErrorKind, PlaybackState, RadioStation, SpectrumMode } from '../types/radio';
import { registerStationClick, searchStations } from './radioApi';

const MAX_RETRIES = 3;
const RETRY_DELAYS_MS = [1500, 3000, 5000];
const BAND_COUNT = 32;

type StateListener = (state: PlaybackState) => void;
type PlayingStationListener = (station: RadioStation) => void;

export const NATIVE_HLS_SUPPORTED = (() => {
  if (typeof document === 'undefined') return false;
  const probe = document.createElement('audio');
  return Boolean(
    probe.canPlayType('application/vnd.apple.mpegurl') ||
      probe.canPlayType('application/x-mpegURL')
  );
})();

/**
 * Motor de audio en vivo equivalente a offscreen.js (v2).
 * - Ruta directa segura por defecto (#audio-direct, nunca conectada a Web Audio).
 * - Elemento separado y descartable para análisis CORS (crossOrigin='anonymous' ANTES de src).
 * - Caché por sesión de stationuuid "sin análisis" tras error CORS o ceros sostenidos.
 * - Distingue error de red (máx. 3 reintentos), HLS no soportado y bloqueo HTTPS.
 */
class WebRadioEngine {
  private audioDirect: HTMLAudioElement;
  private analyzedAudio: HTMLAudioElement | null = null;
  private analyzedSource: MediaElementAudioSourceNode | null = null;

  private audioCtx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private freqData: Uint8Array<ArrayBuffer> | null = null;

  private activeRoute: 'direct' | 'analyzed' = 'direct';
  private noAnalysisUuids = new Set<string>();
  private silentFrames = 0;

  private retryTimer: number | null = null;
  private watchdogTimer: number | null = null;
  private playSessionId = 0;

  private playlist: RadioStation[] = [];
  private includeHttp = false;
  private listeners = new Set<StateListener>();
  private playingListeners = new Set<PlayingStationListener>();

  private state: PlaybackState = {
    status: 'idle',
    station: null,
    volume: 0.8,
    muted: false,
    retryAttempt: 0,
    maxRetries: MAX_RETRIES,
    errorKind: '',
    errorMessage: '',
    spectrumMode: 'organic',
  };

  constructor() {
    this.audioDirect = new Audio();
    this.audioDirect.preload = 'none';
    this.registerMediaSessionHandlers();
  }

  public hydrate(initial: {
    station: RadioStation | null;
    volume: number;
    muted: boolean;
    includeHttp?: boolean;
  }): void {
    if (this.state.status === 'idle' && !this.state.station && initial.station) {
      this.state.station = initial.station;
    }
    this.state.volume = Math.max(0, Math.min(1, initial.volume));
    this.state.muted = initial.muted;
    if (typeof initial.includeHttp === 'boolean') {
      this.includeHttp = initial.includeHttp;
    }
    this.applyVolume();
    this.emit();
  }

  public setIncludeHttp(value: boolean): void {
    this.includeHttp = value;
  }

  public getState(): PlaybackState {
    return { ...this.state };
  }

  public subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  public onStationPlaying(listener: PlayingStationListener): () => void {
    this.playingListeners.add(listener);
    return () => {
      this.playingListeners.delete(listener);
    };
  }

  public setPlaylist(list: RadioStation[]): void {
    this.playlist = list
      .filter((s) => !(s.hls === 1 && !NATIVE_HLS_SUPPORTED))
      .slice(0, 200);
  }

  public play(station: RadioStation, playlist?: RadioStation[]): void {
    if (playlist && playlist.length > 0) {
      this.setPlaylist(playlist);
    }
    registerStationClick(station);
    this.startPlayback(station, true, false);
  }

  public togglePlay(fallback?: RadioStation): void {
    if (
      this.state.status === 'playing' ||
      this.state.status === 'loading' ||
      this.state.status === 'retrying'
    ) {
      this.pause();
      return;
    }
    const target = this.state.station || fallback;
    if (target) {
      registerStationClick(target);
      this.startPlayback(target, true, false);
    }
  }

  public pause(): void {
    this.playSessionId += 1;
    this.clearTimers();
    this.discardAnalyzed();
    this.audioDirect.pause();
    this.state.status = this.state.station ? 'paused' : 'idle';
    this.state.errorKind = '';
    this.state.errorMessage = '';
    this.updateMediaSession();
    this.emit();
  }

  public stop(): void {
    this.playSessionId += 1;
    this.clearTimers();
    this.discardAnalyzed();
    this.resetDirect();
    this.state.status = 'idle';
    this.state.retryAttempt = 0;
    this.state.errorKind = '';
    this.state.errorMessage = '';
    this.updateMediaSession();
    this.emit();
  }

  public setVolume(volume: number): void {
    const v = Math.max(0, Math.min(1, volume));
    this.state.volume = v;
    if (v > 0 && this.state.muted) this.state.muted = false;
    this.applyVolume();
    this.emit();
  }

  public toggleMute(): void {
    this.state.muted = !this.state.muted;
    this.applyVolume();
    this.emit();
  }

  public next(): void {
    this.stepPlaylist(1);
  }

  public prev(): void {
    this.stepPlaylist(-1);
  }

  public async shuffle(fallbackPool?: RadioStation[]): Promise<void> {
    try {
      const randomList = await searchStations({
        order: 'random',
        includeHttp: this.includeHttp,
        limit: 15,
      });
      const candidate = randomList.find(
        (s) =>
          !(s.hls === 1 && !NATIVE_HLS_SUPPORTED) &&
          s.stationuuid !== this.state.station?.stationuuid
      );
      if (candidate) {
        this.play(candidate);
        return;
      }
    } catch {
      // Fallback a lista local
    }

    const pool = (this.playlist.length > 0 ? this.playlist : fallbackPool || []).filter(
      (s) => !(s.hls === 1 && !NATIVE_HLS_SUPPORTED)
    );
    if (pool.length === 0) return;
    const candidates = pool.filter(
      (s) => s.stationuuid !== this.state.station?.stationuuid
    );
    const list = candidates.length > 0 ? candidates : pool;
    const picked = list[Math.floor(Math.random() * list.length)];
    if (picked) this.play(picked, pool);
  }

  /**
   * Lee 32 bandas promediadas del AnalyserNode; si detecta ceros sostenidos
   * mientras reproduce en ruta analizada, descarta ese elemento y conmuta a audio directo.
   */
  public readSpectrumBands(): { bands: Float32Array | null; mode: SpectrumMode } {
    if (this.state.status !== 'playing' || this.activeRoute !== 'analyzed') {
      return { bands: null, mode: 'organic' };
    }

    if (this.analyser && this.freqData && this.state.station) {
      this.analyser.getByteFrequencyData(this.freqData);
      const bands = new Float32Array(BAND_COUNT);
      let energy = 0;
      const usableBins = Math.floor(this.freqData.length * 0.72);

      for (let i = 0; i < BAND_COUNT; i++) {
        const startBin = Math.floor(Math.pow(i / BAND_COUNT, 1.35) * usableBins);
        const endBin = Math.max(
          startBin + 1,
          Math.floor(Math.pow((i + 1) / BAND_COUNT, 1.35) * usableBins)
        );
        let sum = 0;
        let count = 0;
        for (let b = startBin; b < endBin && b < this.freqData.length; b++) {
          sum += this.freqData[b];
          count += 1;
        }
        const avg = count > 0 ? sum / count : 0;
        bands[i] = avg / 255;
        energy += avg;
      }

      if (!this.state.muted && this.state.volume > 0.02 && energy < 8) {
        this.silentFrames += 1;
        if (this.silentFrames >= 72) {
          this.fallbackToDirect(this.playSessionId, this.state.station);
          return { bands: null, mode: 'organic' };
        }
        return { bands: null, mode: 'organic' };
      }

      this.silentFrames = 0;
      return { bands, mode: 'real' };
    }

    return { bands: null, mode: 'organic' };
  }

  private ensureAudioContext(): boolean {
    try {
      if (!this.audioCtx) {
        const Ctx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext })
            .webkitAudioContext;
        if (!Ctx) return false;
        this.audioCtx = new Ctx();
        this.analyser = this.audioCtx.createAnalyser();
        this.analyser.fftSize = 256;
        this.analyser.smoothingTimeConstant = 0.78;
        this.analyser.minDecibels = -86;
        this.analyser.maxDecibels = -18;
        this.analyser.connect(this.audioCtx.destination);
        this.freqData = new Uint8Array(new ArrayBuffer(this.analyser.frequencyBinCount));
      }
      if (this.audioCtx.state === 'suspended') {
        this.audioCtx.resume().catch(() => {});
      }
      return Boolean(this.analyser);
    } catch {
      return false;
    }
  }

  private discardAnalyzed(): void {
    if (this.analyzedSource) {
      try {
        this.analyzedSource.disconnect();
      } catch {
        // Ignorar
      }
      this.analyzedSource = null;
    }
    if (this.analyzedAudio) {
      try {
        this.analyzedAudio.onplaying = null;
        this.analyzedAudio.onwaiting = null;
        this.analyzedAudio.onerror = null;
        this.analyzedAudio.pause();
        this.analyzedAudio.removeAttribute('src');
        this.analyzedAudio.load();
      } catch {
        // Ignorar
      }
      this.analyzedAudio = null;
    }
  }

  private resetDirect(): void {
    try {
      this.audioDirect.onplaying = null;
      this.audioDirect.onwaiting = null;
      this.audioDirect.onerror = null;
      this.audioDirect.pause();
      this.audioDirect.removeAttribute('src');
      this.audioDirect.load();
    } catch {
      // Ignorar
    }
  }

  private startPlayback(
    station: RadioStation,
    resetRetries: boolean,
    forceDirect: boolean
  ): void {
    this.playSessionId += 1;
    const session = this.playSessionId;

    this.clearTimers();
    this.discardAnalyzed();
    this.resetDirect();

    this.state.station = station;
    if (resetRetries) this.state.retryAttempt = 0;
    this.state.errorKind = '';
    this.state.errorMessage = '';
    this.silentFrames = 0;

    if (station.hls === 1 && !NATIVE_HLS_SUPPORTED) {
      this.setTerminalError(
        'unsupported',
        'Formato HLS (.m3u8) no soportado en esta versión.'
      );
      return;
    }

    this.state.status = this.state.retryAttempt > 0 ? 'retrying' : 'loading';

    const skipAnalysis =
      forceDirect ||
      this.noAnalysisUuids.has(station.stationuuid) ||
      !this.ensureAudioContext();

    if (skipAnalysis) {
      this.startDirectRoute(station, session);
    } else {
      this.startAnalyzedRoute(station, session);
    }

    this.watchdogTimer = window.setTimeout(() => {
      if (session !== this.playSessionId) return;
      if (this.state.status === 'loading' || this.state.status === 'retrying') {
        if (this.activeRoute === 'analyzed') {
          this.fallbackToDirect(session, station);
        } else {
          this.handleDirectFailure(session, station, 'Tiempo de espera agotado.');
        }
      }
    }, 13000);
  }

  private startAnalyzedRoute(station: RadioStation, session: number): void {
    this.activeRoute = 'analyzed';
    this.state.spectrumMode = 'real';

    const el = document.createElement('audio');
    el.preload = 'none';
    el.crossOrigin = 'anonymous'; // ANTES de asignar src
    this.analyzedAudio = el;

    try {
      this.analyzedSource = this.audioCtx!.createMediaElementSource(el);
      this.analyzedSource.connect(this.analyser!);
    } catch {
      this.noAnalysisUuids.add(station.stationuuid);
      this.discardAnalyzed();
      this.startDirectRoute(station, session);
      return;
    }

    this.applyVolume();
    this.updateMediaSession();
    this.emit();

    el.onplaying = () => {
      if (session !== this.playSessionId || this.activeRoute !== 'analyzed') return;
      this.clearTimers();
      this.state.status = 'playing';
      this.state.retryAttempt = 0;
      this.state.errorKind = '';
      this.state.errorMessage = '';
      this.silentFrames = 0;
      if (this.audioCtx?.state === 'suspended') {
        this.audioCtx.resume().catch(() => {});
      }
      this.updateMediaSession();
      this.emit();
      for (const fn of this.playingListeners) fn(station);
    };

    el.onwaiting = () => {
      if (session !== this.playSessionId || this.activeRoute !== 'analyzed') return;
      if (this.state.status === 'playing') {
        this.state.status = 'loading';
        this.emit();
      }
    };

    el.onerror = () => {
      if (session !== this.playSessionId || this.activeRoute !== 'analyzed') return;
      this.fallbackToDirect(session, station);
    };

    el.src = station.url_resolved;
    el.load();
    el.play().catch(() => {
      if (session !== this.playSessionId || this.activeRoute !== 'analyzed') return;
      this.fallbackToDirect(session, station);
    });
  }

  private startDirectRoute(station: RadioStation, session: number): void {
    this.activeRoute = 'direct';
    this.state.spectrumMode = 'organic';

    this.applyVolume();
    this.updateMediaSession();
    this.emit();

    this.audioDirect.onplaying = () => {
      if (session !== this.playSessionId || this.activeRoute !== 'direct') return;
      this.clearTimers();
      this.state.status = 'playing';
      this.state.retryAttempt = 0;
      this.state.errorKind = '';
      this.state.errorMessage = '';
      this.updateMediaSession();
      this.emit();
      for (const fn of this.playingListeners) fn(station);
    };

    this.audioDirect.onwaiting = () => {
      if (session !== this.playSessionId || this.activeRoute !== 'direct') return;
      if (this.state.status === 'playing') {
        this.state.status = 'loading';
        this.emit();
      }
    };

    this.audioDirect.onerror = () => {
      if (session !== this.playSessionId || this.activeRoute !== 'direct') return;
      if (this.state.status === 'idle' || this.state.status === 'paused') return;
      this.handleDirectFailure(session, station);
    };

    this.audioDirect.src = station.url_resolved;
    this.audioDirect.load();
    this.audioDirect.play().catch((err) => {
      if (session !== this.playSessionId || this.activeRoute !== 'direct') return;
      if (err?.name === 'NotSupportedError') {
        this.setTerminalError('unsupported', 'Formato de audio no soportado por el navegador.');
        return;
      }
      this.handleDirectFailure(session, station);
    });
  }

  private fallbackToDirect(session: number, station: RadioStation): void {
    if (session !== this.playSessionId) return;
    this.noAnalysisUuids.add(station.stationuuid);
    this.discardAnalyzed();
    this.startDirectRoute(station, session);
  }

  private setTerminalError(kind: ErrorKind, message: string): void {
    this.clearTimers();
    this.discardAnalyzed();
    this.resetDirect();
    this.state.status = 'error';
    this.state.errorKind = kind;
    this.state.errorMessage = message;
    this.state.spectrumMode = 'organic';
    this.updateMediaSession();
    this.emit();
  }

  private handleDirectFailure(
    session: number,
    station: RadioStation,
    customReason = ''
  ): void {
    if (session !== this.playSessionId) return;

    if (station.url_resolved.toLowerCase().startsWith('http://')) {
      this.setTerminalError(
        'https_blocked',
        'Esta estación emite sin HTTPS y Chrome la bloqueó.'
      );
      return;
    }

    this.clearTimers();
    this.resetDirect();

    if (this.state.retryAttempt < MAX_RETRIES) {
      const delay = RETRY_DELAYS_MS[this.state.retryAttempt] || 5000;
      this.state.retryAttempt += 1;
      this.state.status = 'retrying';
      this.state.errorKind = 'network';
      this.state.errorMessage = `Error de red. Reintentando (${this.state.retryAttempt}/${MAX_RETRIES})…`;
      this.emit();

      this.retryTimer = window.setTimeout(() => {
        if (session !== this.playSessionId) return;
        this.startPlayback(station, false, true);
      }, delay);
    } else {
      this.setTerminalError(
        'network',
        customReason || 'La estación no responde tras 3 intentos de conexión.'
      );
    }
  }

  private stepPlaylist(delta: number): void {
    if (this.playlist.length === 0) return;
    const curId = this.state.station?.stationuuid || '';
    const idx = this.playlist.findIndex((s) => s.stationuuid === curId);
    const nextIdx =
      idx === -1 ? 0 : (idx + delta + this.playlist.length) % this.playlist.length;
    this.play(this.playlist[nextIdx]);
  }

  private applyVolume(): void {
    const v = this.state.muted ? 0 : this.state.volume;
    this.audioDirect.volume = v;
    this.audioDirect.muted = this.state.muted;
    if (this.analyzedAudio) {
      this.analyzedAudio.volume = v;
      this.analyzedAudio.muted = this.state.muted;
    }
  }

  private clearTimers(): void {
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.watchdogTimer !== null) {
      window.clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private updateMediaSession(): void {
    if (!('mediaSession' in navigator) || !this.state.station) return;
    const s = this.state.station;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: s.name,
        artist: [s.country, s.tags ? s.tags.split(',')[0].trim() : '']
          .filter(Boolean)
          .join(' · ') || 'Radio por internet',
        album: 'OndaPulse',
        artwork: [{ src: '/extension/icons/icon-128.png', sizes: '128x128', type: 'image/png' }],
      });
      navigator.mediaSession.playbackState =
        this.state.status === 'playing'
          ? 'playing'
          : this.state.status === 'paused'
          ? 'paused'
          : 'none';
    } catch {
      // Ignorar
    }
  }

  private registerMediaSessionHandlers(): void {
    if (!('mediaSession' in navigator)) return;
    const safe = (action: MediaSessionAction, fn: () => void) => {
      try {
        navigator.mediaSession.setActionHandler(action, fn);
      } catch {
        // No soportado
      }
    };
    safe('play', () => this.togglePlay());
    safe('pause', () => this.pause());
    safe('stop', () => this.stop());
    safe('previoustrack', () => this.prev());
    safe('nexttrack', () => this.next());
  }

  private emit(): void {
    const snap = this.getState();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }
}

export const radioEngine = new WebRadioEngine();
