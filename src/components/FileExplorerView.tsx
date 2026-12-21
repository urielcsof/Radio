import { Check, Copy, Download, ExternalLink, FileCode, Image as ImageIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { EXTENSION_FILES } from '../lib/extensionManifest';
import type { ExtensionFileEntry } from '../types/radio';

export function FileExplorerView() {
  const [selected, setSelected] = useState<ExtensionFileEntry>(EXTENSION_FILES[0]);
  const [content, setContent] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setCopied(false);

    if (selected.kind !== 'code') {
      setContent('');
      setLoading(false);
      return;
    }

    setLoading(true);
    fetch(`/extension/${selected.path}`)
      .then((res) => {
        if (!res.ok) throw new Error('No se pudo cargar el archivo');
        return res.text();
      })
      .then((text) => {
        if (!cancelled) {
          setContent(text);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setContent('// Error al cargar el contenido del archivo.');
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [selected]);

  const handleCopy = async () => {
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback silencioso
    }
  };

  const handleDownloadSingle = async () => {
    const res = await fetch(`/extension/${selected.path}`);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = selected.path.split('/').pop() || 'archivo';
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const lineCount = content ? content.split('\n').length : 0;

  return (
    <section
      aria-label="Explorador de archivos de la extensión Manifest V3"
      className="grid grid-cols-1 lg:grid-cols-[290px_1fr] gap-6 items-start"
    >
      <aside className="rounded-xl border border-white/[0.08] bg-[#0D101A] overflow-hidden">
        <div className="px-4 py-3 border-b border-white/[0.08] flex items-center justify-between">
          <h2 className="font-display text-sm font-semibold text-slate-100">
            ondapulse-radio-mv3/
          </h2>
          <span className="font-mono text-xs tabular-nums text-slate-400">
            {EXTENSION_FILES.length} archivos
          </span>
        </div>

        <ul className="divide-y divide-white/[0.05] max-h-[640px] overflow-y-auto op-scroll">
          {EXTENSION_FILES.map((file) => {
            const active = selected.path === file.path;
            return (
              <li key={file.path}>
                <button
                  type="button"
                  onClick={() => setSelected(file)}
                  className={`w-full px-4 py-2.5 text-left flex items-center gap-2.5 transition-colors ${
                    active
                      ? 'bg-cyan-400/12 text-cyan-200'
                      : 'text-slate-300 hover:bg-white/[0.04]'
                  }`}
                >
                  {file.kind === 'image' ? (
                    <ImageIcon className="w-4 h-4 shrink-0 text-violet-400" />
                  ) : (
                    <FileCode className="w-4 h-4 shrink-0 text-cyan-400" />
                  )}
                  <span className="font-mono text-xs truncate">{file.path}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </aside>

      <div className="rounded-xl border border-white/[0.08] bg-[#0D101A] overflow-hidden min-w-0">
        <div className="px-5 py-3.5 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h3 className="font-mono text-sm font-semibold text-slate-100 truncate">
              {selected.path}
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">{selected.role}</p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {selected.path === 'generar-iconos.html' && (
              <a
                href="/extension/generar-iconos.html"
                target="_blank"
                rel="noreferrer"
                className="px-3 py-1.5 rounded-lg border border-cyan-400/40 bg-cyan-400/10 hover:bg-cyan-400/20 text-xs font-medium text-cyan-200 inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                Abrir generador
              </a>
            )}
            {selected.kind === 'code' && (
              <button
                type="button"
                onClick={handleCopy}
                className="px-3 py-1.5 rounded-lg border border-white/10 bg-white/[0.04] hover:bg-white/[0.08] text-xs font-medium text-slate-200 inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
              >
                {copied ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-lime-400" />
                    Copiado
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    Copiar código
                  </>
                )}
              </button>
            )}
            <button
              type="button"
              onClick={handleDownloadSingle}
              className="px-3 py-1.5 rounded-lg border border-white/10 bg-white/[0.04] hover:bg-white/[0.08] text-xs font-medium text-slate-200 inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              Descargar
            </button>
          </div>
        </div>

        {selected.kind === 'image' ? (
          <div className="p-10 flex flex-col items-center justify-center gap-5 bg-[#080A12]">
            <div className="p-6 rounded-2xl border border-white/[0.08] bg-[#0F1320]">
              <img
                src={`/extension/${selected.path}`}
                alt={selected.role}
                className="block mx-auto"
                style={{ imageRendering: selected.path.includes('16') ? 'pixelated' : 'auto' }}
              />
            </div>
            <div className="text-center text-xs text-slate-400 space-y-1">
              <p className="text-slate-200 font-medium">{selected.label}</p>
              <p>También regenerable localmente desde generar-iconos.html con un clic.</p>
            </div>
          </div>
        ) : loading ? (
          <div className="p-6 space-y-2.5">
            {Array.from({ length: 12 }).map((_, i) => (
              <div key={i} className="h-4 rounded bg-white/[0.04] animate-pulse" />
            ))}
          </div>
        ) : (
          <div>
            {selected.path === 'icon.svg' && (
              <div className="px-5 py-4 border-b border-white/[0.06] bg-[#0A0D17] flex items-center gap-4">
                <img src="/extension/icon.svg" alt="Vista previa icon.svg" width={52} height={52} />
                <div className="text-xs text-slate-400">
                  <p className="text-slate-200 font-medium">Vista previa vectorial</p>
                  <p>Usado directamente en popup.html y replicado en canvas por generar-iconos.html.</p>
                </div>
              </div>
            )}
            <div className="px-5 py-2 border-b border-white/[0.05] bg-[#090B13] text-[11px] font-mono tabular-nums text-slate-500 flex items-center justify-between">
              <span>{selected.language || 'texto'}</span>
              <span>{lineCount} líneas</span>
            </div>
            <pre className="p-5 overflow-auto max-h-[580px] op-scroll font-mono text-[12.5px] leading-relaxed text-slate-200 bg-[#080A12]">
              <code>{content}</code>
            </pre>
          </div>
        )}
      </div>
    </section>
  );
}
