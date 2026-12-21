import { useState } from 'react';

const PALETTE_PAIRS: Array<[string, string]> = [
  ['#0E7490', '#6D28D9'],
  ['#1D4ED8', '#7E22CE'],
  ['#0F766E', '#4D7C0F'],
  ['#0369A1', '#4338CA'],
  ['#6D28D9', '#0891B2'],
  ['#4D7C0F', '#0E7490'],
];

function hashStr(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function getInitials(name: string): string {
  const cleaned = name.replace(/[^\p{L}\p{N}\s]/gu, ' ').trim();
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  return (cleaned.slice(0, 2) || 'FM').toUpperCase();
}

interface StationAvatarProps {
  name: string;
  favicon?: string;
  size?: 'sm' | 'md';
}

export function StationAvatar({ name, favicon, size = 'sm' }: StationAvatarProps) {
  const [imgState, setImgState] = useState<'idle' | 'loaded' | 'error'>('idle');
  const pair = PALETTE_PAIRS[hashStr(name || 'radio') % PALETTE_PAIRS.length];
  const dims = size === 'md' ? 'w-11 h-11 text-xs' : 'w-9 h-9 text-[11px]';

  const hasValidFavicon = Boolean(favicon && /^https?:\/\//i.test(favicon) && imgState !== 'error');

  return (
    <div
      className={`${dims} relative shrink-0 rounded-[9px] overflow-hidden flex items-center justify-center border border-white/12 select-none`}
      style={{ background: `linear-gradient(135deg, ${pair[0]}, ${pair[1]})` }}
    >
      <span
        className={`font-display font-bold text-slate-50 tracking-wide transition-opacity duration-150 ${
          imgState === 'loaded' ? 'opacity-0' : 'opacity-100'
        }`}
        aria-hidden="true"
      >
        {getInitials(name)}
      </span>

      {hasValidFavicon && (
        <img
          src={favicon}
          alt={`Logotipo de ${name}`}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onLoad={(e) => {
            const img = e.currentTarget;
            if (img.naturalWidth > 4 && img.naturalHeight > 4) {
              setImgState('loaded');
            } else {
              setImgState('error');
            }
          }}
          onError={() => setImgState('error')}
          className={`absolute inset-0 w-full h-full object-cover bg-[#0F172A] transition-opacity duration-200 ${
            imgState === 'loaded' ? 'opacity-100' : 'opacity-0'
          }`}
        />
      )}
    </div>
  );
}
