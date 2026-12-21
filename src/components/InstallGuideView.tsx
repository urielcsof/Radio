import { CheckSquare, Square } from 'lucide-react';
import { useEffect, useState } from 'react';

const QA_STORAGE_KEY = 'ondapulse_qa_checks_v2';

const QA_ITEMS = [
  {
    id: 'mx-and-discover',
    title: '1. Suena una estación de México y una de Descubrir',
    expected:
      'Resultado esperado: Ambas pestañas cargan en vivo desde Radio Browser (countrycode=MX y catálogo general), muestran metadatos completos y al hacer clic reproducen audio con estado «En vivo».',
  },
  {
    id: 'popup-close-reopen',
    title: '2. Cierras el popup y sigue sonando; lo reabres y refleja estado real',
    expected:
      'Resultado esperado: Al cerrar el popup, el audio continúa sin interrupción en el documento offscreen y el icono muestra «▶». Al reabrir el popup, el puerto sincroniza de inmediato la estación, el estado «En vivo» y el ecualizador en marcha.',
  },
  {
    id: 'offscreen-30s-recreate',
    title: '3. Pausas, esperas más de 30 segundos, das play y vuelve a sonar',
    expected:
      'Resultado esperado: Chrome descarga el offscreen tras ~30 s sin audio. Al pulsar Play de nuevo, background.js detecta su ausencia con getContexts, recrea el offscreen sin condición de carrera y reanuda la estación.',
  },
  {
    id: 'favorites-backup-corrupt',
    title: '4. Favoritos persisten tras reiniciar Chrome; exportar/importar y JSON corrupto',
    expected:
      'Resultado esperado: Al reiniciar Chrome siguen guardados favoritos, volumen y última estación (lista sin autoplay). Exportar descarga un JSON válido; importar fusiona sin duplicar por stationuuid; un JSON corrupto muestra aviso claro sin tocar los favoritos existentes.',
  },
  {
    id: 'cors-equalizer-never-silent',
    title: '5. Ecualizador se mueve con y sin CORS, y el audio jamás queda mudo',
    expected:
      'Resultado esperado: Con emisoras con CORS usa el AnalyserNode real; si un stream rechaza CORS o devuelve ceros sostenidos, descarta el elemento analizado, conmuta al elemento directo con el mismo volumen y continúa con animación orgánica.',
  },
  {
    id: 'search-filter-broken',
    title: '6. Buscar y filtrar responde sin congelarse; stream caído avisa y ofrece siguiente',
    expected:
      'Resultado esperado: El buscador con debounce (300 ms) cancela peticiones anteriores (AbortController) y pagina en bloques de 50 sin trabar la UI. Un stream caído reintenta hasta 3 veces ante error de red y ofrece el botón «Siguiente».',
  },
  {
    id: 'hls-and-http-specific',
    title: '7. Una estación HLS y una sin HTTPS muestran su aviso específico',
    expected:
      'Resultado esperado: Las estaciones HLS se ven atenuadas con «HLS · formato no soportado en esta versión». Al activar «Incluir estaciones sin HTTPS» y fallar una http://, muestra «Esta estación emite sin HTTPS y Chrome la bloqueó».',
  },
];

export function InstallGuideView() {
  const [checked, setChecked] = useState<Record<string, boolean>>(() => {
    try {
      const saved = localStorage.getItem(QA_STORAGE_KEY);
      return saved ? JSON.parse(saved) : {};
    } catch {
      return {};
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem(QA_STORAGE_KEY, JSON.stringify(checked));
    } catch {
      // Ignorar
    }
  }, [checked]);

  const completedCount = QA_ITEMS.filter((item) => checked[item.id]).length;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-10 items-start">
      <div className="space-y-10">
        <section>
          <h2 className="font-display text-2xl font-semibold text-slate-100 [text-wrap:balance]">
            Instalación sin empaquetar en Google Chrome
          </h2>
          <p className="text-sm text-slate-400 mt-2 leading-relaxed">
            Sin paso de compilación, sin código remoto y sin claves API. El paquete ZIP ya incluye los 4 iconos PNG generados y además el archivo local <span className="font-mono text-slate-200">generar-iconos.html</span> por si copias solo los archivos de texto.
          </p>

          <ol className="mt-6 space-y-4 border-t border-white/[0.08] pt-5">
            {[
              {
                step: '01',
                title: 'Descarga y descomprime el ZIP',
                desc: 'Pulsa «Descargar extensión (.zip)» arriba y extrae la carpeta ondapulse-radio-mv3 en una ruta permanente.',
              },
              {
                step: '02',
                title: 'Si copiaste los archivos manualmente sin PNG, genera los iconos',
                desc: 'Si faltan los archivos icons/icon-16/32/48/128.png, Chrome mostrará un error al cargar el manifest.json ("Could not load icon"). Abre generar-iconos.html en tu navegador, descarga los 4 PNG y colócalos dentro de icons/. (El ZIP descargado aquí ya los trae incluidos.)',
              },
              {
                step: '03',
                title: 'Abre chrome://extensions y activa Modo de desarrollador',
                desc: 'En Chrome escribe chrome://extensions en la barra de direcciones y activa el interruptor «Modo de desarrollador» arriba a la derecha.',
              },
              {
                step: '04',
                title: 'Carga la carpeta sin empaquetar y fíjala',
                desc: 'Pulsa «Cargar extensión sin empaquetar», selecciona ondapulse-radio-mv3 y fija OndaPulse en tu barra de herramientas.',
              },
            ].map((item) => (
              <li
                key={item.step}
                className="flex items-start gap-4 pb-4 border-b border-white/[0.06] last:border-b-0"
              >
                <span className="font-mono text-xs tabular-nums text-cyan-400 pt-0.5 shrink-0">
                  {item.step}.
                </span>
                <div>
                  <h3 className="text-sm font-semibold text-slate-100">{item.title}</h3>
                  <p className="text-[13px] text-slate-400 mt-1 leading-relaxed">
                    {item.desc}
                  </p>
                </div>
              </li>
            ))}
          </ol>
        </section>

        <section className="border-t border-white/[0.08] pt-7">
          <h2 className="font-display text-xl font-semibold text-slate-100">
            Decisiones y límites honestos en Manifest V3
          </h2>
          <dl className="mt-5 space-y-5 text-[13px]">
            <div>
              <dt className="font-semibold text-slate-200">
                Tres contextos estrictos y despertar del Service Worker
              </dt>
              <dd className="text-slate-400 mt-1 leading-relaxed">
                Solo <span className="font-mono text-slate-300">background.js</span> toca <span className="font-mono text-slate-300">chrome.storage.local</span>. Al despertar tras inactividad reconstruye el estado desde storage y consulta al documento offscreen antes de responder por el puerto <span className="font-mono text-slate-300">chrome.runtime.connect</span>.
              </dd>
            </div>

            <div>
              <dt className="font-semibold text-slate-200">
                HLS (.m3u8) sin librería externa en v2
              </dt>
              <dd className="text-slate-400 mt-1 leading-relaxed">
                Para mantener la extensión 100% libre de librerías de terceros y sin scripts remotos, esta versión detecta <span className="font-mono text-slate-300">hls===1</span> y comprueba <span className="font-mono text-slate-300">canPlayType(&apos;application/vnd.apple.mpegurl&apos;)</span>. En Chrome de escritorio las emisoras HLS aparecen atenuadas con su aviso específico, dejando documentado en <span className="font-mono text-slate-300">offscreen.js</span> el punto exacto para integrar una copia local de <span className="font-mono text-slate-300">hls.js</span>.
              </dd>
            </div>

            <div>
              <dt className="font-semibold text-slate-200">
                Trampa CORS de Web Audio API resuelta con elemento descartable
              </dt>
              <dd className="text-slate-400 mt-1 leading-relaxed">
                Un elemento <span className="font-mono text-slate-300">&lt;audio&gt;</span> pasado por <span className="font-mono text-slate-300">createMediaElementSource</span> no puede desconectarse para volver a sonar directo y entrega silencio si faltan cabeceras CORS. <span className="font-mono text-slate-300">offscreen.js</span> crea un elemento separado con <span className="font-mono text-slate-300">crossOrigin=&quot;anonymous&quot;</span> antes del <span className="font-mono text-slate-300">src</span>; si falla o devuelve ceros sostenidos, lo descarta, pasa a <span className="font-mono text-slate-300">#audio-direct</span> y recuerda el <span className="font-mono text-slate-300">stationuuid</span> en caché de sesión.
              </dd>
            </div>

            <div>
              <dt className="font-semibold text-slate-200">
                Permisos mínimos sin *://*/*
              </dt>
              <dd className="text-slate-400 mt-1 leading-relaxed">
                Solo se declaran <span className="font-mono text-slate-300">storage</span>, <span className="font-mono text-slate-300">offscreen</span> y <span className="font-mono text-slate-300">https://*.api.radio-browser.info/*</span>. El audio en <span className="font-mono text-slate-300">&lt;audio&gt;</span> no requiere permisos de host globales.
              </dd>
            </div>
          </dl>
        </section>
      </div>

      {/* Lista interactiva de 7 pruebas manuales v2 */}
      <section className="rounded-xl border border-white/[0.08] bg-[#0D101A] p-6">
        <div className="flex items-baseline justify-between gap-4 pb-4 border-b border-white/[0.08]">
          <div>
            <h2 className="font-display text-xl font-semibold text-slate-100">
              Lista de pruebas manuales (v2)
            </h2>
            <p className="text-xs text-slate-400 mt-1">
              Marca cada verificación al probar la extensión instalada en Chrome.
            </p>
          </div>
          <span className="font-mono text-xs tabular-nums text-cyan-400 shrink-0">
            {completedCount} / {QA_ITEMS.length}
          </span>
        </div>

        <ul className="divide-y divide-white/[0.06] mt-2">
          {QA_ITEMS.map((item) => {
            const done = Boolean(checked[item.id]);
            return (
              <li key={item.id} className="py-3.5">
                <button
                  type="button"
                  onClick={() => setChecked((p) => ({ ...p, [item.id]: !p[item.id] }))}
                  className="w-full text-left flex items-start gap-3 group"
                  aria-pressed={done}
                >
                  {done ? (
                    <CheckSquare className="w-4 h-4 text-lime-400 mt-0.5 shrink-0" />
                  ) : (
                    <Square className="w-4 h-4 text-slate-500 group-hover:text-cyan-400 mt-0.5 shrink-0 transition-colors" />
                  )}
                  <div>
                    <span
                      className={`block text-sm font-medium ${
                        done ? 'line-through text-slate-500' : 'text-slate-100'
                      }`}
                    >
                      {item.title}
                    </span>
                    <span className="block text-[12.5px] text-slate-400 mt-1 leading-relaxed">
                      {item.expected}
                    </span>
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}
