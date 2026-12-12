'use strict';
/**
 * Medidas da peça inteira a partir de quadros pequenos em cinza (passada rápida, sem render):
 * trechos sem novidade, quadro vazio e uso do quadro. Puro: recebe os quadros, devolve números e avisos.
 * Limiares vindos da medição às cegas de 11/12/2026 (peças julgadas paradas tinham 49–55% do tempo sem
 * novidade e até 3,3 s seguidos; as que enchiam o quadro tinham caixa média de 62–75%, as vazias 44–55%).
 */
const r2 = v => Math.round(v * 100) / 100;

function analyzeFrames(frames, { w, h, fps, duration }) {
  const N = w * h, n = frames.length, time = i => r2(i / fps);
  if (!n) return { summary: {}, checks: [] };
  // tinta: pixel que difere do tom mais comum do quadro (o fundo)
  const ink = [], box = [], rect = [];
  const third = { top: 0, bottom: 0, left: 0, right: 0, all: 0 };
  for (const g of frames) {
    const hist = new Uint32Array(256); for (let i = 0; i < N; i++) hist[g[i]]++;
    let bg = 0; for (let v = 1; v < 256; v++) if (hist[v] > hist[bg]) bg = v;
    let c = 0, x0 = w, x1 = -1, y0 = h, y1 = -1;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (Math.abs(g[y * w + x] - bg) > 24) {
      c++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (y < h / 3) third.top++; else if (y >= h * 2 / 3) third.bottom++;
      if (x < w / 3) third.left++; else if (x >= w * 2 / 3) third.right++;
    }
    third.all += c; ink.push(c / N);
    box.push(x1 < 0 ? 0 : ((x1 - x0 + 1) * (y1 - y0 + 1)) / N);
    rect.push(x1 < 0 ? null : [x0 / w, y0 / h, (x1 + 1) / w, (y1 + 1) / h]);
  }
  // sem novidade: em meio segundo quase nenhuma célula grossa mudou (deriva lenta de escala conta como parado)
  const cell = 5, cw = Math.ceil(w / cell), ch = Math.ceil(h / cell), CN = cw * ch, K = Math.max(1, Math.round(fps * 0.5));
  const coarse = frames.map(g => { const a = new Float32Array(CN), k = new Uint16Array(CN); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = Math.floor(y / cell) * cw + Math.floor(x / cell); a[i] += g[y * w + x]; k[i]++; } for (let i = 0; i < CN; i++) a[i] /= k[i] || 1; return a; });
  const quiet = [], share = []; let run = 0, start = 0;
  const close = () => { if (run >= Math.max(1, Math.round(fps * 0.5))) quiet.push([start, start + run + K]); run = 0; };
  for (let f = 0; f + K < n; f++) { let c = 0; for (let i = 0; i < CN; i++) if (Math.abs(coarse[f][i] - coarse[f + K][i]) > 10) c++; share[f] = c / CN; if (c / CN < 0.035) { if (!run) start = f; run++; } else close(); }
  close();
  for (let i = 0; i + 1 < quiet.length; i++) quiet[i][1] = Math.min(quiet[i][1], quiet[i + 1][0]); // o trecho acaba onde algo muda
  // mudança progressiva (água subindo, linha sendo escrita, barra enchendo): pouco a cada meio segundo, mas soma.
  // O trecho é cortado onde o acumulado desde o seu começo passa de 5% das células com mudança forte (deriva lenta de escala não chega lá).
  const far = (a, b) => { let c = 0; for (let i = 0; i < CN; i++) if (Math.abs(coarse[a][i] - coarse[b][i]) > 36) c++; return c / CN; };
  for (let q = 0; q < quiet.length; q++) { const [a, b] = quiet[q], end = Math.min(n - 1, b); for (let f = a + 1; f <= end; f++) if (far(a, f) >= 0.05) { quiet.splice(q, 1, [a, f], [f, b]); break; } }
  const stretches = quiet.map(([a, b]) => ({ start: time(a), end: Math.min(r2(duration), time(b)), atEnd: b >= n - 1, changed: +(Math.max(0, ...share.slice(a, Math.max(a + 1, b - K))) * 100).toFixed(2) }));
  const quietFrames = quiet.reduce((s, [a, b]) => s + (Math.min(n, b) - a), 0);
  const avg = a => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);
  const checks = [];
  // 1. trecho sem novidade (o fim pode segurar mais)
  const longMid = stretches.filter(s => !s.atEnd && s.end - s.start >= 1.3), longEnd = stretches.filter(s => s.atEnd && s.end - s.start >= 2.3);
  if (longMid.length) checks.push({ kind: 'nothing_changes', times: longMid.slice(0, 8).map(s => [s.start, s.end]), changedPct: longMid.slice(0, 8).map(s => s.changed), needPct: 3.5, longest: r2(Math.max(...longMid.map(s => s.end - s.start))),
    fix: 'Nesses trechos menos de 3,5% do quadro muda a cada meio segundo, por mais de ~1,3 s (deriva lenta e detalhe pequeno entrando não contam); changedPct diz o máximo que mudou em cada trecho. Faça a história avançar ali (o próximo dado entra, o objeto se transforma, a cena troca) ou encurte o trecho. Não invente movimento só para passar no aviso: coisa que some e volta, ou gesto repetido, lê como defeito. Mudança que progride (enchendo, sendo escrita) já conta quando soma 5% do quadro. Texto que precisa de tempo de leitura: mantenha o texto parado e avance outra parte da cena.' });
  if (longEnd.length) checks.push({ kind: 'long_final_hold', times: longEnd.map(s => [s.start, s.end]), fix: 'O final segura mais de ~2,3 s sem nada mudar. Segure 1,5–2 s com um movimento secundário, ou encurte. Se o último texto precisa de mais que isso para ser lido, o aviso some sozinho: o tempo de leitura manda.' });
  // 2. quadro vazio: no começo e no meio (transição que esvazia a tela)
  const empty = ink.map(v => v < 0.004);
  if (empty[0]) { let e = 0; while (e < n && empty[e]) e++; checks.push({ kind: 'first_frame_empty', until: time(e), fix: 'O primeiro quadro está vazio. Comece com o elemento principal já na tela (a entrada pode continuar a partir dele).' }); }
  // capa: o primeiro quadro tem bem menos coisa que o resto da peça (a entrada ainda nem começou)
  { const sorted = [...ink].sort((a, b) => a - b), med = sorted[Math.floor(n / 2)] || 0;
    if (!empty[0] && med > 0.02 && ink[0] < med * 0.35) { let e = 0; while (e < n && ink[e] < med * 0.6) e++; checks.push({ kind: 'first_frame_weak', inkPct: r2(ink[0] * 100), typicalPct: r2(med * 100), until: time(e), fix: `O primeiro quadro tem ${Math.round(ink[0] / med * 100)}% do que a peça costuma ter na tela e só enche em ${time(e)} s. Ele é a capa (miniatura, primeira impressão): comece com o elemento principal e o título já no lugar e legíveis, e anime a partir daí (escala, deslocamento curto, cor), em vez de trazer tudo de fora do quadro.` }); } }
  // tela lisa no meio de uma troca: só o fundo (um selo ou rodapé pequeno pode ficar), entre dois trechos cheios
  { const peak = Math.max(...ink), thin = ink.map(v => v < Math.max(0.004, Math.min(0.015, peak * 0.1))), bare = [];
    for (let i = 1; i < n - 1; i++) if (thin[i] && !thin[i - 1]) { let e = i; while (e < n && thin[e]) e++; if (e < n && e - i >= Math.max(2, Math.round(fps * 0.2)) && !empty.slice(i, e).every(Boolean) && Math.max(...ink.slice(Math.max(0, i - 5), i)) > 0.04 && Math.max(...ink.slice(e, e + 5)) > 0.04) bare.push([time(i), time(e)]); i = e; }
    if (bare.length) checks.push({ kind: 'bare_frame_mid', times: bare.slice(0, 6), fix: 'Nesses instantes a tela fica só com o fundo (no máximo um selo ou rodapé) entre duas cenas cheias: lê como buraco. A cena nova começa a entrar enquanto a cortina ainda cobre, ou a cortina carrega o primeiro elemento da cena seguinte.' }); }
  const gaps = []; for (let i = 1; i < n - 1; i++) if (empty[i] && !empty[i - 1]) { let e = i; while (e < n && empty[e]) e++; if (e < n && e - i >= Math.max(2, Math.round(fps * 0.2))) gaps.push([time(i), time(e)]); i = e; }
  if (gaps.length) checks.push({ kind: 'empty_frame_mid', times: gaps.slice(0, 8), fix: 'A tela fica vazia no meio da peça (transição que apaga tudo antes de o próximo entrar). Sobreponha a saída e a entrada, ou faça um elemento cobrir o quadro.' });
  // 3. uso do quadro: conteúdo pequeno por muito tempo, e lado que nunca recebe nada
  const small = []; run = 0;
  const closeSmall = i => { if (run >= Math.round(fps * 1.5)) { const part = rect.slice(i - run, i).filter(Boolean); const m = k => r2(avg(part.map(p => p[k]))); small.push({ start: time(i - run), end: time(i), box: part.length ? [m(0), m(1), m(2), m(3)] : null }); } run = 0; };
  for (let i = 0; i < n; i++) { if (ink[i] > 0 && box[i] < 0.35) run++; else closeSmall(i); }
  closeSmall(n);
  if (small.length) checks.push({ kind: 'frame_underused', times: small.slice(0, 8).map(s => [s.start, s.end]), contentBox: small[0].box,
    fix: 'Nesses trechos tudo o que aparece cabe em menos de 35% do quadro (contentBox = esquerda, topo, direita, base, de 0 a 1). Aumente o elemento principal (pelo menos 40% do quadro) e componha para os quatro cantos.' });
  // na média da peça inteira o conteúdo cabe em menos da metade do quadro (nenhum trecho isolado chega a ser acusado)
  const boxMean = avg(box.filter((b, i) => ink[i] > 0));
  if (!checks.some(c => c.kind === 'frame_underused') && boxMean > 0 && boxMean < 0.5) checks.push({ kind: 'frame_underused', contentBoxMean: r2(boxMean), fix: `Na média da peça o conteúdo ocupa só ${Math.round(boxMean * 100)}% do quadro, concentrado numa parte dele. Faça o elemento principal crescer e o desenho chegar às bordas (pode sangrar para fora). No vertical, a margem de segurança vale para o texto: o desenho ocupa a altura inteira.` });
  if (third.all > N * n * 0.02) {
    const sides = ['top', 'bottom', 'left', 'right'].filter(s => third[s] / third.all < 0.04), name = { top: 'o terço de cima', bottom: 'o terço de baixo', left: 'o terço da esquerda', right: 'o terço da direita' };
    if (sides.length) checks.push({ kind: 'side_never_used', sides, fix: `Em toda a peça ${sides.map(s => name[s]).join(' e ')} fica praticamente vazio. Distribua o conteúdo pelo quadro inteiro.` });
  }
  // trocas de cena: picos de mudança; o meio de cada uma é onde sobram restos da cena anterior
  const peaks = []; for (let f = 1; f + 1 < share.length; f++) if (share[f] >= 0.3 && share[f] >= share[f - 1] && share[f] > share[f + 1]) { const t = time(f + K / 2); if (!peaks.length || t - peaks[peaks.length - 1] >= 0.8) peaks.push(t); }
  // cena que abre vazia: depois de uma troca, a tela fica com bem menos coisa do que a cena vai ter, por 0,4 s ou mais (fundo novo e uma legenda, esperando o desenho entrar)
  { const slow = []; for (let q = 0; q < peaks.length; q++) { const a0 = Math.min(n - 1, Math.round(peaks[q] * fps) + Math.round(fps * 0.2)), b0 = Math.min(n, q + 1 < peaks.length ? Math.round(peaks[q + 1] * fps) - Math.round(fps * 0.2) : n); if (b0 - a0 < Math.round(fps * 0.8)) continue;
      const seg = ink.slice(a0, b0), med = [...seg].sort((x, y) => x - y)[Math.floor(seg.length / 2)]; if (med < 0.03 || ink[a0] >= med * 0.35) continue; let e = a0; while (e < b0 && ink[e] < med * 0.6) e++;
      if (e - a0 >= Math.round(fps * 0.3)) slow.push([time(a0), time(e)]); }
    if (slow.length) checks.push({ kind: 'scene_opens_empty', times: slow.slice(0, 6), fix: 'Depois dessas trocas a cena nova fica quase vazia (fundo e pouco mais) por 0,4 s ou mais, até o desenho entrar: em qualquer quadro desse intervalo parece um buraco. A cena já chega com o elemento principal no lugar (a transição o revela), e o resto anima a partir dele; legenda sozinha sobre fundo liso não abre cena.' }); }
  // peça inteira numa cena só: o fundo e a composição nunca trocam
  if (duration >= 8 && !peaks.length) checks.push({ kind: 'single_scene', fix: `Em ${Math.round(duration)} s nenhuma troca muda mais de 30% do quadro: a peça inteira é uma cena só, com coisas entrando por cima. Divida em atos: cada ato com seu fundo (a cor troca na virada; de um claro para outro claro parecido não conta, a troca precisa de contraste) e seu objeto dominante, ligados por uma transição que cobre o quadro. Plano único só quando a ideia é um plano único, e aí a câmera ou o objeto central precisa mudar de escala.` });
  return {
    transitions: peaks.slice(0, 8),
    summary: { samples: n, sampleFps: r2(fps), nothingChangesShare: r2(quietFrames / n), longestNothingChanges: r2(Math.max(0, ...stretches.filter(s => !s.atEnd).map(s => s.end - s.start))), finalHold: r2(Math.max(0, ...stretches.filter(s => s.atEnd).map(s => s.end - s.start))), contentBoxMean: r2(avg(box)), inkMean: r2(avg(ink)), emptySeconds: r2(empty.filter(Boolean).length / fps) },
    checks
  };
}

module.exports = { analyzeFrames };
