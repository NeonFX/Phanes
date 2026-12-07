'use strict';

/**
 * Vídeo HDR (iPhone grava HLG em HEVC 10 bits por padrão; Android, GoPro e DJI gravam HLG ou PQ/HDR10) levado para
 * SDR BT.709, o espaço de tudo o que o Phanes mostra e exporta. Sem isto, a conversão só trocava a matriz: as
 * primárias BT.2020 e a curva HDR eram lidas como BT.709 e o quadro saía apagado (na medida, metade da saturação).
 *
 * Mapeamento: o branco de referência HDR (203 nits, BT.2408: 75% do sinal HLG, 58% do PQ) vira o branco SDR. O
 * mobius é linear até 70% do branco e comprime suave o que vem acima, até o pico de 1000 nits (4,926 × o branco; fixo,
 * para não depender do palpite do FFmpeg sobre quadros já lineares), sem dessaturar os realces. Medido num vídeo SDR
 * convertido para HLG e PQ e trazido de volta: SSIM 0,99, brilho igual e saturação a 2% do original; cores puras no
 * branco perdem ~10% para caber os realces. Sem mapear: metade da saturação; hable e reinhard ficaram mais escuros.
 * Usa o zscale (zimg) e o tonemap do FFmpeg, que o build do instalador tem. Um FFmpeg sem eles (configurado à mão)
 * faz a mesma conta por valor em 16 bits (lutrgb + matriz BT.2020→709 em luz linear), medida igual: filmagem real
 * SSIM 0,992–0,994 nos dois caminhos; barras puras 0,944–0,948 contra 0,940–0,944.
 */

/** Transferência HDR da mídia sondada (colorTransfer do ffprobe): 'hlg', 'pq' ou null (SDR ou desconhecida). */
function hdrTransfer(info) {
  const t = String(info?.colorTransfer || '');
  return t === 'arib-std-b67' ? 'hlg' : t === 'smpte2084' ? 'pq' : null;
}

/**
 * Filtro do FFmpeg que leva o quadro HDR para SDR BT.709 (yuv420p, faixa limitada ou completa), para entrar numa
 * cadeia depois da redução de tamanho (o mapeamento em ponto flutuante custa por pixel). '' para mídia SDR.
 * A entrada é declarada (BT.2020, a curva e a faixa sondadas): arquivo com a curva marcada e o resto em branco não quebra.
 */
function toneMapFilter(info, { range = 'tv', zscale = zscaleAvailable() } = {}) {
  const t = hdrTransfer(info);
  if (!t) return '';
  if (!zscale) return directToneMap(t, info, range);
  const tin = t === 'hlg' ? 'arib-std-b67' : 'smpte2084';
  return `zscale=tin=${tin}:pin=bt2020:min=bt2020nc:rin=${info.fullRange ? 'pc' : 'tv'}:t=linear:p=bt2020:npl=203,format=gbrpf32le,zscale=p=bt709,`
    + `tonemap=tonemap=mobius:param=0.7:peak=4.926:desat=0,zscale=t=bt709:m=bt709:r=${range === 'pc' ? 'pc' : 'tv'},format=yuv420p`;
}

/** O FFmpeg em uso tem zscale e tonemap? Antes da descoberta terminar, sim: é o build do instalador quase sempre, e a
 * fila de proxies (o caminho mais comum do HDR) espera a descoberta. */
function zscaleAvailable() {
  const tools = require('../../integrations/tool-locator');
  if (!tools.toolCapabilitiesReady()) return true;
  return tools.getToolCapabilities().ffmpeg?.filters?.zscale !== false;
}

// mobius do tonemap (param 0.7, pico 4,926 × o branco), em luz linear relativa ao branco de referência
const J = 0.7, PEAK = 4.926;
const MA = -J * J * (PEAK - 1) / (J * J - 2 * J + PEAK), MB = (J * J - 2 * J * PEAK + PEAK) / (PEAK - 1);
const MK = (MB * MB + 2 * MB * J + J * J) / (MB - MA);

/**
 * O mesmo mapeamento sem o zscale: o quadro vai para RGB de 16 bits (matriz BT.2020), cada valor sai da curva HDR
 * para a luz relativa ao branco de 203 nits (HLG com o OOTF de 1000 nits, gama 1,2; PQ em nits / 203), guardada
 * dividida pelo pico para caber em 0..1; as primárias mudam em luz linear e só então vêm o mobius e a curva de tela
 * BT.1886 (gama 2,4, a mesma do zscale), na ordem do caminho principal. Mobius antes das primárias, por canal,
 * tirava 18% da saturação das cores puras. As expressões viram tabelas de 65536 entradas ao abrir o filtro: por
 * pixel é uma consulta.
 */
function directToneMap(t, info, range) {
  const e = 'val/maxval';
  const rel = t === 'hlg'
    ? `1000/203*pow(if(lte(${e},0.5),pow(${e},2)/3,(exp((${e}-0.55991073)/0.17883277)+0.28466892)/12),1.2)`
    : `10000/203*pow(max(pow(${e},1/78.84375)-0.8359375,0)/(18.8515625-18.6875*pow(${e},1/78.84375)),1/0.1593017578125)`;
  // vírgula e ponto e vírgula da expressão escapados: no grafo de filtros eles separam filtros e cadeias
  const esc = s => s.replace(/[,;]/g, m => `\\${m}`);
  const lin = esc(`min(1,${rel}/${PEAK})*maxval`);
  const out = esc(`st(0,${PEAK}*${e});pow(min(1,if(lte(ld(0),${J}),ld(0),${MK}*(ld(0)+${MA})/(ld(0)+${MB}))),1/2.4)*maxval`);
  return `scale=in_color_matrix=bt2020:in_range=${info.fullRange ? 'pc' : 'tv'},format=gbrp16le,lutrgb=r=${lin}:g=${lin}:b=${lin},`
    + 'colorchannelmixer=rr=1.6605:rg=-0.5876:rb=-0.0728:gr=-0.1246:gg=1.1329:gb=-0.0083:br=-0.0182:bg=-0.1006:bb=1.1187,'
    + `lutrgb=r=${out}:g=${out}:b=${out},scale=out_color_matrix=bt709:out_range=${range === 'pc' ? 'pc' : 'tv'},format=yuv420p`;
}

module.exports = { hdrTransfer, toneMapFilter };
