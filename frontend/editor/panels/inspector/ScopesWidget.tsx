// Escopos de medição em tempo real (Histograma RGB, Waveform Luma, Vectorscope Cb/Cr)
// baseados nos pixels realmente exibidos no canvas de preview (window.CSColorPipeline.computeScopes).
import { useCallback, useEffect, useRef, useState } from 'react';
import { IconButton } from '../../ds/components';
import { state, subscribe, fmtDecimal } from 'legacy:store';
import { samplePreviewCanvas } from 'legacy:player';

type ScopeMode = 'all' | 'histogram' | 'waveform' | 'vectorscope';

interface ScopesData {
  sampleCount: number;
  stats: {
    meanLuma: number;
    contrastSpan: number;
    p03: number;
    p97: number;
    meanSaturation: number;
    tempBiasRB: number;
    tintBiasGM: number;
    clippedHighPct: number;
    crushedLowPct: number;
  };
  histogram: { r: number[]; g: number[]; b: number[]; luma: number[]; max: number };
  waveform: { cols: number; rows: number; data: number[]; max: number };
  vectorscope: { size: number; data: number[]; max: number };
}

function drawHistogram(canvas: HTMLCanvasElement | null, hist: ScopesData['histogram']) {
  if (!canvas || !hist) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#0d0e12';
  ctx.fillRect(0, 0, W, H);

  // Grades de referência (0%, 25%, 50%, 75%, 100%)
  ctx.strokeStyle = 'rgba(255,255,255,0.08)';
  ctx.lineWidth = 1;
  for (let i = 1; i < 4; i++) {
    const x = Math.round((W * i) / 4) + 0.5;
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
  }

  const bins = hist.luma.length;
  const maxVal = Math.max(1, hist.max || 1);
  const drawChannel = (arr: number[], fill: string, stroke: string) => {
    ctx.beginPath();
    ctx.moveTo(0, H);
    for (let i = 0; i < bins; i++) {
      const x = (i / Math.max(1, bins - 1)) * W;
      const norm = Math.sqrt(Math.min(1, (arr[i] || 0) / maxVal));
      ctx.lineTo(x, H - norm * (H - 3));
    }
    ctx.lineTo(W, H);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1;
    ctx.stroke();
  };

  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  drawChannel(hist.r, 'rgba(235, 78, 78, 0.34)', 'rgba(255, 110, 110, 0.78)');
  drawChannel(hist.g, 'rgba(72, 204, 108, 0.34)', 'rgba(108, 232, 138, 0.78)');
  drawChannel(hist.b, 'rgba(78, 138, 245, 0.34)', 'rgba(122, 174, 255, 0.78)');
  ctx.restore();
  drawChannel(hist.luma, 'rgba(255, 255, 255, 0.14)', 'rgba(255, 255, 255, 0.75)');
}

function drawWaveform(canvas: HTMLCanvasElement | null, wf: ScopesData['waveform']) {
  if (!canvas || !wf) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#0d0e12';
  ctx.fillRect(0, 0, W, H);

  // Linhas IRE (25, 50, 75)
  ctx.strokeStyle = 'rgba(255,255,255,0.09)';
  ctx.lineWidth = 1;
  for (const pct of [0.25, 0.5, 0.75]) {
    const y = Math.round(H * pct) + 0.5;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
  }

  const { cols, rows, data, max } = wf;
  const cw = W / cols;
  const ch = H / rows;
  const denom = Math.max(1, max || 1);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const v = data[r * cols + c] || 0;
      if (!v) continue;
      const intensity = Math.min(1, Math.pow(v / denom, 0.42) * 1.15);
      const hot = r === 0 || r === rows - 1;
      ctx.fillStyle = hot
        ? `rgba(255, 196, 82, ${Math.min(1, intensity * 1.2).toFixed(2)})`
        : `rgba(116, 226, 178, ${intensity.toFixed(2)})`;
      ctx.fillRect(Math.floor(c * cw), Math.floor(r * ch), Math.ceil(cw), Math.ceil(ch));
    }
  }
}

function drawVectorscope(canvas: HTMLCanvasElement | null, vs: ScopesData['vectorscope']) {
  if (!canvas || !vs) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const S = canvas.width;
  const H = canvas.height;
  const cx = S / 2, cy = H / 2;
  const radius = Math.min(S, H) * 0.46;

  ctx.clearRect(0, 0, S, H);
  ctx.fillStyle = '#0d0e12';
  ctx.fillRect(0, 0, S, H);

  // Círculos de saturação e eixos + linha I (skin tone ~ 123°)
  ctx.strokeStyle = 'rgba(255,255,255,0.1)';
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.arc(cx, cy, radius, 0, Math.PI * 2); ctx.stroke();
  ctx.beginPath(); ctx.arc(cx, cy, radius * 0.5, 0, Math.PI * 2); ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(cx - radius, cy); ctx.lineTo(cx + radius, cy);
  ctx.moveTo(cx, cy - radius); ctx.lineTo(cx, cy + radius);
  ctx.stroke();

  // Linha de tom de pele (Q/I aproximada)
  const skinAngle = (-123 * Math.PI) / 180;
  ctx.strokeStyle = 'rgba(255, 194, 132, 0.28)';
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(cx + Math.cos(skinAngle) * radius, cy + Math.sin(skinAngle) * radius);
  ctx.stroke();

  const { size, data, max } = vs;
  const cw = S / size, ch = H / size;
  const denom = Math.max(1, max || 1);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const v = data[y * size + x] || 0;
      if (!v) continue;
      const k = Math.min(1, Math.pow(v / denom, 0.42) * 1.25);
      const cb = x / (size - 1) - 0.5;
      const cr = 0.5 - y / (size - 1);
      const rr = Math.round(Math.max(70, Math.min(255, 165 + cr * 180)));
      const bb = Math.round(Math.max(70, Math.min(255, 165 + cb * 180)));
      const gg = Math.round(Math.max(70, Math.min(255, 175 - cr * 90 - cb * 60)));
      ctx.fillStyle = `rgba(${rr},${gg},${bb},${k.toFixed(2)})`;
      ctx.fillRect(Math.floor(x * cw), Math.floor(y * ch), Math.ceil(cw), Math.ceil(ch));
    }
  }
}

export function ScopesWidget() {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<ScopeMode>('all');
  const [scopes, setScopes] = useState<ScopesData | null>(null);

  const histRef = useRef<HTMLCanvasElement | null>(null);
  const wfRef = useRef<HTMLCanvasElement | null>(null);
  const vsRef = useRef<HTMLCanvasElement | null>(null);
  const lastRunRef = useRef(0);
  const timerRef = useRef<number | null>(null);

  const measureNow = useCallback(() => {
    if (!open) return;
    const cp = (window as any).CSColorPipeline;
    if (!cp?.computeScopes) return;
    const img = samplePreviewCanvas(240);
    if (!img) {
      setScopes(null);
      return;
    }
    const res: ScopesData = cp.computeScopes(img, {
      waveformCols: 96,
      waveformRows: 64,
      vectorscopeSize: 80
    });
    setScopes(res);
  }, [open]);

  const scheduleMeasure = useCallback(() => {
    if (!open) return;
    const now = performance.now();
    const minGap = state.playing ? 110 : 40;
    const elapsed = now - lastRunRef.current;
    if (elapsed >= minGap) {
      lastRunRef.current = now;
      measureNow();
      return;
    }
    if (timerRef.current !== null) return;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      lastRunRef.current = performance.now();
      measureNow();
    }, minGap - elapsed);
  }, [open, measureNow]);

  useEffect(() => {
    if (!open) return;
    measureNow();
    const unsubs = [
      subscribe('rendered', scheduleMeasure),
      subscribe('timeline', scheduleMeasure),
      subscribe('livechange', scheduleMeasure),
      subscribe('playhead', () => { if (!state.playing) scheduleMeasure(); })
    ];
    return () => {
      unsubs.forEach(off => off());
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [open, measureNow, scheduleMeasure]);

  useEffect(() => {
    if (!open || !scopes) return;
    if (mode === 'all' || mode === 'histogram') drawHistogram(histRef.current, scopes.histogram);
    if (mode === 'all' || mode === 'waveform') drawWaveform(wfRef.current, scopes.waveform);
    if (mode === 'all' || mode === 'vectorscope') drawVectorscope(vsRef.current, scopes.vectorscope);
  }, [open, mode, scopes]);

  return (
    <div className="cs-subpanel">
      <div className="cs-subpanel__head">
        <button type="button" className="cs-subpanel__toggle" onClick={() => setOpen(o => !o)}>
          {open ? '▾' : '▸'} Escopos (RGB / Waveform / Vector)
        </button>
        {open && (
          <IconButton icon="reset" size="sm" label="Atualizar escopos agora" onClick={measureNow} />
        )}
      </div>
      {open && (
        <div className="cs-subpanel__body cs-scopes">
          <div className="cs-scopes__tabs" role="tablist" aria-label="Modo dos escopos">
            {([
              ['all', 'Todos'],
              ['histogram', 'RGB'],
              ['waveform', 'Wave'],
              ['vectorscope', 'Vector']
            ] as Array<[ScopeMode, string]>).map(([k, lbl]) => (
              <button key={k} type="button" role="tab" aria-selected={mode === k}
                className={`cs-scopes__tab${mode === k ? ' is-on' : ''}`}
                onClick={() => setMode(k)}>
                {lbl}
              </button>
            ))}
          </div>

          {!scopes ? (
            <div className="cs-scopes__empty">Aguardando quadro do player…</div>
          ) : (
            <>
              <div className={`cs-scopes__grid is-${mode}`}>
                {(mode === 'all' || mode === 'histogram') && (
                  <div className="cs-scopes__box">
                    <div className="cs-scopes__title">Histograma RGB</div>
                    <canvas ref={histRef} width={220} height={82} aria-label="Histograma RGB" />
                  </div>
                )}
                {(mode === 'all' || mode === 'waveform') && (
                  <div className="cs-scopes__box">
                    <div className="cs-scopes__title">Waveform Luma</div>
                    <canvas ref={wfRef} width={220} height={82} aria-label="Waveform de luminância" />
                  </div>
                )}
                {(mode === 'all' || mode === 'vectorscope') && (
                  <div className="cs-scopes__box cs-scopes__box--sq">
                    <div className="cs-scopes__title">Vectorscope</div>
                    <canvas ref={vsRef} width={116} height={116} aria-label="Vectorscope Cb/Cr" />
                  </div>
                )}
              </div>
              <div className="cs-scopes__stats">
                <span>Luma {Math.round(scopes.stats.meanLuma * 100)}%</span>
                <span>Sat {Math.round(scopes.stats.meanSaturation * 100)}%</span>
                <span className={scopes.stats.clippedHighPct > 2 ? 'is-warn' : ''}>
                  Altas {fmtDecimal(scopes.stats.clippedHighPct, 1)}%
                </span>
                <span className={scopes.stats.crushedLowPct > 2 ? 'is-warn' : ''}>
                  Pretos {fmtDecimal(scopes.stats.crushedLowPct, 1)}%
                </span>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
