/**
 * OndaPulse — Visualizador de Espectro Neón (Canvas 2D)
 *
 * - Responde en tiempo real a las 32 bandas del AnalyserNode enviadas por offscreen.js.
 * - Cuando un stream carece de cabeceras CORS o el analizador devuelve silencio,
 *   transiciona suavemente a un sintetizador orgánico multi-armónico (curvas de pulso
 *   musical con ataques y caídas suaves, nunca barras aleatorias bruscas).
 * - Respeta prefers-reduced-motion deteniendo el bucle animado y mostrando una vista estática.
 * - Dos modos visuales: Barras neón con picos flotantes ('bars') y Curva espectral ('curve').
 */

const BAND_COUNT = 32;

export class NeonVisualizer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: true });

    this.mode = 'organic'; // 'real' | 'organic'
    this.style = 'bars'; // 'bars' | 'curve'
    this.isPlaying = false;
    this.isLoading = false;
    this.volume = 0.8;
    this.muted = false;

    this.targetBands = new Float32Array(BAND_COUNT);
    this.currentBands = new Float32Array(BAND_COUNT);
    this.peakCaps = new Float32Array(BAND_COUNT);
    this.bandPhases = Float32Array.from({ length: BAND_COUNT }, (_, i) => i * 0.43 + 0.2);

    this.rafId = null;
    this.startTime = performance.now();
    this.lastRealFrameAt = 0;

    this.motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    this.reducedMotion = this.motionQuery.matches;
    this.motionQuery.addEventListener('change', (e) => {
      this.reducedMotion = e.matches;
      if (this.reducedMotion) {
        this.stop();
        this.drawStaticFrame();
      } else {
        this.start();
      }
    });

    this.resize();
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = this.canvas.getBoundingClientRect();
    const width = Math.max(240, Math.round(rect.width || 360));
    const height = Math.max(56, Math.round(rect.height || 68));
    this.canvas.width = width * dpr;
    this.canvas.height = height * dpr;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.width = width;
    this.height = height;
    if (this.reducedMotion) {
      this.drawStaticFrame();
    }
  }

  setPlaybackState({ isPlaying, isLoading, mode, volume, muted }) {
    if (typeof isPlaying === 'boolean') this.isPlaying = isPlaying;
    if (typeof isLoading === 'boolean') this.isLoading = isLoading;
    if (mode === 'real' || mode === 'organic') this.mode = mode;
    if (typeof volume === 'number') this.volume = volume;
    if (typeof muted === 'boolean') this.muted = muted;

    if (this.reducedMotion) {
      this.drawStaticFrame();
    }
  }

  setStyle(style) {
    this.style = style === 'curve' ? 'curve' : 'bars';
    if (this.reducedMotion) {
      this.drawStaticFrame();
    }
  }

  pushRealSpectrum(bands, mode) {
    if (mode === 'real' || mode === 'organic') {
      this.mode = mode;
    }
    if (!Array.isArray(bands) || bands.length === 0) return;

    const len = Math.min(BAND_COUNT, bands.length);
    for (let i = 0; i < len; i++) {
      this.targetBands[i] = Math.max(0, Math.min(1, bands[i] / 255));
    }
    this.lastRealFrameAt = performance.now();
  }

  start() {
    if (this.reducedMotion) {
      this.drawStaticFrame();
      return;
    }
    if (this.rafId !== null) return;
    const loop = (now) => {
      this.rafId = requestAnimationFrame(loop);
      this.render(now);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  stop() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  /**
   * Genera una envolvente espectral musical orgánica cuando el stream no envía CORS.
   */
  computeOrganicTargets(now) {
    const t = (now - this.startTime) * 0.001;
    const effectiveGain = this.muted ? 0.08 : 0.35 + this.volume * 0.65;

    // Pulso rítmico base (~114 BPM con micro-modulación orgánica)
    const beatPulse = Math.pow(0.5 + 0.5 * Math.sin(t * 5.95), 2.2);
    const subSwell = 0.5 + 0.5 * Math.sin(t * 1.35 + 0.8);
    const phrase = 0.72 + 0.28 * Math.sin(t * 0.48);

    for (let i = 0; i < BAND_COUNT; i++) {
      const norm = i / (BAND_COUNT - 1);
      // Perfil acústico realista: graves y medios más presentes, agudos suaves
      const bassEnvelope = Math.exp(-Math.pow((norm - 0.14) / 0.22, 2)) * (0.45 + 0.55 * beatPulse);
      const midEnvelope =
        Math.exp(-Math.pow((norm - 0.46) / 0.26, 2)) *
        (0.35 + 0.45 * (0.5 + 0.5 * Math.sin(t * 3.1 + this.bandPhases[i])));
      const highEnvelope =
        Math.exp(-Math.pow((norm - 0.82) / 0.22, 2)) *
        (0.18 + 0.32 * (0.5 + 0.5 * Math.sin(t * 4.7 + i * 0.9)));

      const ripple = 0.1 * Math.sin(t * 2.4 + i * 0.55) * subSwell;
      const val = (bassEnvelope * 0.88 + midEnvelope * 0.72 + highEnvelope * 0.5 + ripple) * phrase * effectiveGain;
      this.targetBands[i] = Math.max(0.05, Math.min(0.96, val));
    }
  }

  computeLoadingTargets(now) {
    const t = (now - this.startTime) * 0.003;
    const scanPos = ((Math.sin(t) + 1) / 2) * (BAND_COUNT - 1);
    for (let i = 0; i < BAND_COUNT; i++) {
      const dist = Math.abs(i - scanPos);
      this.targetBands[i] = 0.08 + Math.exp(-dist * dist * 0.14) * 0.42;
    }
  }

  render(now) {
    const useReal =
      this.isPlaying &&
      this.mode === 'real' &&
      now - this.lastRealFrameAt < 650;

    if (this.isLoading && !this.isPlaying) {
      this.computeLoadingTargets(now);
    } else if (this.isPlaying && !useReal) {
      this.computeOrganicTargets(now);
    } else if (!this.isPlaying) {
      for (let i = 0; i < BAND_COUNT; i++) {
        this.targetBands[i] = 0.04;
      }
    }

    // Interpolación suave con ataque rápido y caída gravitatoria
    for (let i = 0; i < BAND_COUNT; i++) {
      const target = this.targetBands[i];
      const cur = this.currentBands[i];
      const lerpFactor = target > cur ? 0.32 : 0.14;
      this.currentBands[i] = cur + (target - cur) * lerpFactor;

      if (this.currentBands[i] > this.peakCaps[i]) {
        this.peakCaps[i] = this.currentBands[i];
      } else {
        this.peakCaps[i] = Math.max(this.currentBands[i], this.peakCaps[i] - 0.008);
      }
    }

    this.drawFrame();
  }

  drawStaticFrame() {
    for (let i = 0; i < BAND_COUNT; i++) {
      const norm = i / (BAND_COUNT - 1);
      const base = this.isPlaying
        ? 0.22 + 0.45 * Math.sin(norm * Math.PI) * (0.7 + 0.3 * Math.cos(i * 0.8))
        : 0.06;
      this.currentBands[i] = base;
      this.peakCaps[i] = base;
    }
    this.drawFrame();
  }

  drawFrame() {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;

    ctx.clearRect(0, 0, w, h);

    // Línea base sutil
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.07)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h - 1.5);
    ctx.lineTo(w, h - 1.5);
    ctx.stroke();

    // Degradado horizontal iridiscente: Cian -> Violeta -> Lima
    const grad = ctx.createLinearGradient(0, 0, w, 0);
    grad.addColorStop(0, '#22D3EE');
    grad.addColorStop(0.54, '#A855F7');
    grad.addColorStop(1, '#A3E635');

    if (this.style === 'curve') {
      this.drawCurveStyle(ctx, w, h, grad);
    } else {
      this.drawBarsStyle(ctx, w, h, grad);
    }
  }

  drawBarsStyle(ctx, w, h, grad) {
    const gap = 3;
    const barW = Math.max(2, (w - gap * (BAND_COUNT - 1)) / BAND_COUNT);
    const maxBarH = h - 8;

    ctx.fillStyle = grad;

    for (let i = 0; i < BAND_COUNT; i++) {
      const val = this.currentBands[i];
      const barH = Math.max(3, val * maxBarH);
      const x = i * (barW + gap);
      const y = h - 2 - barH;
      const radius = Math.min(2.5, barW / 2);

      ctx.beginPath();
      ctx.roundRect(x, y, barW, barH, [radius, radius, 1, 1]);
      ctx.fill();

      // Tapa luminosa del pico
      if (this.isPlaying) {
        const peakY = h - 2 - Math.max(3, this.peakCaps[i] * maxBarH) - 2.5;
        ctx.fillStyle = 'rgba(241, 245, 249, 0.78)';
        ctx.fillRect(x, Math.max(1, peakY), barW, 1.5);
        ctx.fillStyle = grad;
      }
    }
  }

  drawCurveStyle(ctx, w, h, grad) {
    const step = w / (BAND_COUNT - 1);
    const maxAmp = h - 10;

    const points = [];
    for (let i = 0; i < BAND_COUNT; i++) {
      points.push({
        x: i * step,
        y: h - 3 - this.currentBands[i] * maxAmp,
      });
    }

    // Relleno translúcido debajo de la curva
    const fillGrad = ctx.createLinearGradient(0, 4, 0, h);
    fillGrad.addColorStop(0, 'rgba(34, 211, 238, 0.28)');
    fillGrad.addColorStop(0.65, 'rgba(168, 85, 247, 0.14)');
    fillGrad.addColorStop(1, 'rgba(163, 230, 53, 0.02)');

    ctx.beginPath();
    ctx.moveTo(0, h - 2);
    ctx.lineTo(points[0].x, points[0].y);
    for (let i = 0; i < points.length - 1; i++) {
      const midX = (points[i].x + points[i + 1].x) / 2;
      const midY = (points[i].y + points[i + 1].y) / 2;
      ctx.quadraticCurveTo(points[i].x, points[i].y, midX, midY);
    }
    const last = points[points.length - 1];
    ctx.lineTo(last.x, last.y);
    ctx.lineTo(w, h - 2);
    ctx.closePath();
    ctx.fillStyle = fillGrad;
    ctx.fill();

    // Trazo principal neón
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    for (let i = 0; i < points.length - 1; i++) {
      const midX = (points[i].x + points[i + 1].x) / 2;
      const midY = (points[i].y + points[i + 1].y) / 2;
      ctx.quadraticCurveTo(points[i].x, points[i].y, midX, midY);
    }
    ctx.lineTo(last.x, last.y);
    ctx.strokeStyle = grad;
    ctx.lineWidth = 2.2;
    ctx.lineCap = 'round';
    ctx.stroke();
  }
}
