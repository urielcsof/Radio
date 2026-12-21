import { useEffect, useRef } from 'react';
import { radioEngine } from '../lib/webAudioEngine';
import type { PlaybackStatus, VisualizerStyle } from '../types/radio';

interface EqualizerCanvasProps {
  status: PlaybackStatus;
  volume: number;
  muted: boolean;
  styleMode: VisualizerStyle;
}

const BAND_COUNT = 32;

export function EqualizerCanvas({
  status,
  volume,
  muted,
  styleMode,
}: EqualizerCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const propsRef = useRef({ status, volume, muted, styleMode });
  propsRef.current = { status, volume, muted, styleMode };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) return;

    const currentBands = new Float32Array(BAND_COUNT);
    const targetBands = new Float32Array(BAND_COUNT);
    const peakCaps = new Float32Array(BAND_COUNT);
    const phases = Float32Array.from({ length: BAND_COUNT }, (_, i) => i * 0.43 + 0.2);

    const startTime = performance.now();
    let rafId: number | null = null;
    let width = 372;
    let height = 58;

    const motionMq = window.matchMedia('(prefers-reduced-motion: reduce)');
    let reducedMotion = motionMq.matches;

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const rect = canvas.getBoundingClientRect();
      width = Math.max(220, Math.round(rect.width || 372));
      height = Math.max(52, Math.round(rect.height || 58));
      canvas.width = width * dpr;
      canvas.height = height * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);

    const drawFrame = () => {
      const { status: st, styleMode: sm } = propsRef.current;
      const isPlaying = st === 'playing';
      ctx.clearRect(0, 0, width, height);

      ctx.strokeStyle = 'rgba(255, 255, 255, 0.07)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, height - 1.5);
      ctx.lineTo(width, height - 1.5);
      ctx.stroke();

      const grad = ctx.createLinearGradient(0, 0, width, 0);
      grad.addColorStop(0, '#22D3EE');
      grad.addColorStop(0.54, '#A855F7');
      grad.addColorStop(1, '#A3E635');

      if (sm === 'curve') {
        const step = width / (BAND_COUNT - 1);
        const maxAmp = height - 10;
        const pts = Array.from({ length: BAND_COUNT }, (_, i) => ({
          x: i * step,
          y: height - 3 - currentBands[i] * maxAmp,
        }));

        const fillGrad = ctx.createLinearGradient(0, 4, 0, height);
        fillGrad.addColorStop(0, 'rgba(34, 211, 238, 0.28)');
        fillGrad.addColorStop(0.65, 'rgba(168, 85, 247, 0.14)');
        fillGrad.addColorStop(1, 'rgba(163, 230, 53, 0.02)');

        ctx.beginPath();
        ctx.moveTo(0, height - 2);
        ctx.lineTo(pts[0].x, pts[0].y);
        for (let i = 0; i < pts.length - 1; i++) {
          const midX = (pts[i].x + pts[i + 1].x) / 2;
          const midY = (pts[i].y + pts[i + 1].y) / 2;
          ctx.quadraticCurveTo(pts[i].x, pts[i].y, midX, midY);
        }
        ctx.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].y);
        ctx.lineTo(width, height - 2);
        ctx.closePath();
        ctx.fillStyle = fillGrad;
        ctx.fill();

        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 0; i < pts.length - 1; i++) {
          const midX = (pts[i].x + pts[i + 1].x) / 2;
          const midY = (pts[i].y + pts[i + 1].y) / 2;
          ctx.quadraticCurveTo(pts[i].x, pts[i].y, midX, midY);
        }
        ctx.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].y);
        ctx.strokeStyle = grad;
        ctx.lineWidth = 2.2;
        ctx.lineCap = 'round';
        ctx.stroke();
      } else {
        const gap = 3;
        const barW = Math.max(2, (width - gap * (BAND_COUNT - 1)) / BAND_COUNT);
        const maxBarH = height - 8;

        for (let i = 0; i < BAND_COUNT; i++) {
          const barH = Math.max(3, currentBands[i] * maxBarH);
          const x = i * (barW + gap);
          const y = height - 2 - barH;
          const r = Math.min(2.5, barW / 2);

          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.roundRect(x, y, barW, barH, [r, r, 1, 1]);
          ctx.fill();

          if (isPlaying) {
            const peakY = height - 2 - Math.max(3, peakCaps[i] * maxBarH) - 2.5;
            ctx.fillStyle = 'rgba(241, 245, 249, 0.78)';
            ctx.fillRect(x, Math.max(1, peakY), barW, 1.5);
          }
        }
      }
    };

    const drawStatic = () => {
      const isPlaying = propsRef.current.status === 'playing';
      for (let i = 0; i < BAND_COUNT; i++) {
        const norm = i / (BAND_COUNT - 1);
        const val = isPlaying
          ? 0.22 + 0.45 * Math.sin(norm * Math.PI) * (0.7 + 0.3 * Math.cos(i * 0.8))
          : 0.06;
        currentBands[i] = val;
        peakCaps[i] = val;
      }
      drawFrame();
    };

    const tick = (now: number) => {
      rafId = requestAnimationFrame(tick);
      const { status: st, volume: vol, muted: m } = propsRef.current;

      if (st === 'loading' || st === 'retrying') {
        const t = (now - startTime) * 0.003;
        const scan = ((Math.sin(t) + 1) / 2) * (BAND_COUNT - 1);
        for (let i = 0; i < BAND_COUNT; i++) {
          const d = Math.abs(i - scan);
          targetBands[i] = 0.08 + Math.exp(-d * d * 0.14) * 0.42;
        }
      } else if (st === 'playing') {
        const { bands } = radioEngine.readSpectrumBands();
        if (bands) {
          for (let i = 0; i < BAND_COUNT; i++) targetBands[i] = bands[i];
        } else {
          // Síntesis orgánica multi-armónica cuando CORS impide leer FFT
          const t = (now - startTime) * 0.001;
          const gain = m ? 0.08 : 0.35 + vol * 0.65;
          const beat = Math.pow(0.5 + 0.5 * Math.sin(t * 5.95), 2.2);
          const swell = 0.5 + 0.5 * Math.sin(t * 1.35 + 0.8);
          const phrase = 0.72 + 0.28 * Math.sin(t * 0.48);

          for (let i = 0; i < BAND_COUNT; i++) {
            const norm = i / (BAND_COUNT - 1);
            const bass = Math.exp(-Math.pow((norm - 0.14) / 0.22, 2)) * (0.45 + 0.55 * beat);
            const mid =
              Math.exp(-Math.pow((norm - 0.46) / 0.26, 2)) *
              (0.35 + 0.45 * (0.5 + 0.5 * Math.sin(t * 3.1 + phases[i])));
            const high =
              Math.exp(-Math.pow((norm - 0.82) / 0.22, 2)) *
              (0.18 + 0.32 * (0.5 + 0.5 * Math.sin(t * 4.7 + i * 0.9)));
            const ripple = 0.1 * Math.sin(t * 2.4 + i * 0.55) * swell;
            targetBands[i] = Math.max(
              0.05,
              Math.min(0.96, (bass * 0.88 + mid * 0.72 + high * 0.5 + ripple) * phrase * gain)
            );
          }
        }
      } else {
        for (let i = 0; i < BAND_COUNT; i++) targetBands[i] = 0.04;
      }

      for (let i = 0; i < BAND_COUNT; i++) {
        const cur = currentBands[i];
        const tgt = targetBands[i];
        currentBands[i] = cur + (tgt - cur) * (tgt > cur ? 0.32 : 0.14);
        peakCaps[i] =
          currentBands[i] > peakCaps[i]
            ? currentBands[i]
            : Math.max(currentBands[i], peakCaps[i] - 0.008);
      }

      drawFrame();
    };

    const onMotionChange = (e: MediaQueryListEvent) => {
      reducedMotion = e.matches;
      if (reducedMotion) {
        if (rafId !== null) cancelAnimationFrame(rafId);
        rafId = null;
        drawStatic();
      } else if (rafId === null) {
        rafId = requestAnimationFrame(tick);
      }
    };

    motionMq.addEventListener('change', onMotionChange);

    if (reducedMotion) {
      drawStatic();
    } else {
      rafId = requestAnimationFrame(tick);
    }

    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      ro.disconnect();
      motionMq.removeEventListener('change', onMotionChange);
    };
  }, []);

  return (
    <div className="rounded-md bg-[#05070D]/80 border border-white/[0.06] px-1.5 pt-1 pb-0.5">
      <canvas
        ref={canvasRef}
        className="block w-full h-[58px]"
        aria-hidden="true"
      />
    </div>
  );
}
