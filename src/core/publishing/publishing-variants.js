'use strict';
/**
 * Teste A/B de título e miniatura (até 3 versões: A, B, C).
 *
 * A versão principal é a que o programa envia pela API (o título e a miniatura da proposta). As outras ficam guardadas
 * na publicação para o teste nativo da rede — no YouTube, "Testar e comparar" no Studio, que não tem API: o programa dá
 * os passos, os textos e os arquivos; o usuário inicia o teste lá. O YouTube distribui as versões e escolhe pela maior
 * fatia do tempo de exibição (dias a duas semanas) e aplica a vencedora sozinho.
 *
 * Ao registrar o resultado, a vencedora vira aprendizado: uma preferência PROPOSTA no aprendizado editorial (o usuário
 * aceita ou não) e o histórico de testes (history) mostra o que as vencedoras tinham em comum — número, pergunta,
 * tamanho, fala direta — para o agente escrever o próximo título com base no que este canal mostrou.
 */
const IDS = ['A', 'B', 'C'];

module.exports = function createVariants(deps) {
  const { readState, mutate, findPub, note, pubView, lookups, cleanText, cleanThumbnail, LIMITS, EDITABLE, settleAfterEdit, isHuman, actorName, fail, iso } = deps;

  const sent = pub => Boolean(pub.remote?.id) || pub.state === 'published' || pub.state === 'scheduled';

  /** Grava as versões (1 a 3; null apaga). A primeira herda título e miniatura da proposta quando não vierem. */
  function setVariants(id, { variants, primary } = {}, actor) {
    return mutate(actorName(actor), state => {
      const pub = findPub(state, id);
      if (pub.variants?.status === 'done') fail('INVALID_STATE', 'O teste desta publicação já terminou; o resultado fica guardado. Para outro teste, prepare outra publicação.', 409);
      if (variants === null) {
        delete pub.variants;
        note(pub, actor, 'variants', 'versões apagadas');
        return { summary: `Versões A/B apagadas: “${pub.metadata.title}”`, publication: pubView(pub, state, lookups(), { full: isHuman(actor) }) };
      }
      if (!Array.isArray(variants) || !variants.length || variants.length > 3) fail('INVALID_ARGUMENTS', 'variants: de 1 a 3 versões ({ title, thumbnailPath, note }).', 400, { field: 'variants' });
      const prev = pub.variants?.list || [];
      const list = variants.map((v, i) => {
        if (!v || typeof v !== 'object') fail('INVALID_ARGUMENTS', `variants[${i}] deve ser um objeto.`, 400, { field: 'variants' });
        const old = prev[i] || {};
        const title = v.title !== undefined ? cleanText(v.title, `variants[${i}].title`, LIMITS.title) : (old.title || (i === 0 ? pub.metadata.title || '' : ''));
        let thumbnail = v.thumbnailPath !== undefined ? cleanThumbnail(v.thumbnailPath, pub.projectId, actor) : (old.thumbnail !== undefined ? old.thumbnail : (i === 0 ? pub.metadata.thumbnail || null : null));
        if (thumbnail === undefined) thumbnail = null;
        if (!title) fail('INVALID_ARGUMENTS', `A versão ${IDS[i]} precisa de título.`, 400, { field: 'variants' });
        return { id: IDS[i], title, thumbnail, note: v.note !== undefined ? cleanText(v.note, `variants[${i}].note`, 300) : old.note || '' };
      });
      const sig = v => `${v.title}|${v.thumbnail?.path || ''}`;
      if (new Set(list.map(sig)).size !== list.length) fail('INVALID_ARGUMENTS', 'Duas versões estão iguais (mesmo título e mesma miniatura). Cada versão testa uma ideia diferente.', 400, { field: 'variants' });
      const main = primary ? String(primary).toUpperCase() : (pub.variants?.primary && list.some(v => v.id === pub.variants.primary) ? pub.variants.primary : 'A');
      if (!list.some(v => v.id === main)) fail('INVALID_ARGUMENTS', `primary deve ser uma das versões: ${list.map(v => v.id).join(', ')}.`, 400, { field: 'primary' });
      pub.variants = { list, primary: main, status: pub.variants?.status === 'running' ? 'running' : 'draft', ...(pub.variants?.startedAt ? { startedAt: pub.variants.startedAt } : {}), updatedAt: iso(), by: actorName(actor) };
      // antes do envio, a principal é o que vai pela API (título e miniatura da proposta): muda a proposta e pede aprovação
      let changedProposal = false;
      if (!sent(pub) && EDITABLE.includes(pub.state)) {
        const v = list.find(x => x.id === main);
        if (pub.metadata.title !== v.title || (pub.metadata.thumbnail?.path || null) !== (v.thumbnail?.path || null)) {
          pub.metadata.title = v.title; pub.metadata.thumbnail = v.thumbnail || null;
          settleAfterEdit(pub, actor);
          changedProposal = true;
        }
      }
      note(pub, actor, 'variants', `${list.length} versão(ões); principal ${main}`);
      return { summary: `Versões A/B: ${list.length} para “${pub.metadata.title}”${changedProposal ? ` (a principal ${main} entra na proposta)` : ''}`, publication: pubView(pub, state, lookups(), { full: isHuman(actor) }) };
    });
  }

  /** Passos do teste na rede (YouTube Studio) e o estado "em teste". Exige o vídeo já na rede e 2+ versões. */
  function startTest(id, actor) {
    return mutate(actorName(actor), state => {
      const pub = findPub(state, id);
      if (pub.provider !== 'youtube') fail('NOT_SUPPORTED', 'O teste nativo de título e miniatura é do YouTube. Nas outras redes, publique as versões em dias diferentes e compare pelo desempenho.', 409);
      const v = pub.variants;
      if (!v || v.list.length < 2) fail('INVALID_ARGUMENTS', 'Prepare pelo menos duas versões (action=variants).', 400);
      if (v.status === 'done') fail('INVALID_STATE', 'Este teste já terminou.', 409);
      if (!sent(pub)) fail('INVALID_STATE', 'O teste começa com o vídeo na rede: aprove e envie primeiro; depois inicie o teste no Studio.', 409);
      v.status = 'running'; v.startedAt = v.startedAt || iso(); v.updatedAt = iso();
      note(pub, actor, 'ab-test', 'teste iniciado no Studio');
      return { summary: `Teste A/B em andamento: “${pub.metadata.title}”`, publication: pubView(pub, state, lookups(), { full: isHuman(actor) }), steps: stepsOf(pub) };
    });
  }

  function stepsOf(pub) {
    const v = pub.variants, others = v.list.filter(x => x.id !== v.primary);
    const thumbs = v.list.filter(x => x.thumbnail).length, titles = new Set(v.list.map(x => x.title)).size;
    const kind = thumbs >= 2 && titles >= 2 ? 'título e miniatura' : thumbs >= 2 ? 'miniatura' : 'título';
    return {
      kind, studioUrl: pub.remote?.id ? `https://studio.youtube.com/video/${encodeURIComponent(pub.remote.id)}/edit` : pub.remote?.studioUrl || null,
      steps: [
        'Abra o vídeo no YouTube Studio (Detalhes).',
        `Em Miniatura, escolha "Testar e comparar" (${kind}).`,
        `Mantenha a versão ${v.primary} (já está no vídeo) e acrescente ${others.map(o => o.id).join(' e ')}${thumbs >= 2 ? ' com os arquivos de miniatura abaixo' : ''}${titles >= 2 ? ' e os títulos abaixo' : ''}.`,
        'Inicie o teste. O YouTube mostra as versões a públicos diferentes, escolhe a que teve a maior fatia do tempo de exibição e a aplica sozinho (de alguns dias a duas semanas).',
        'Quando terminar, registre a vencedora aqui (action=test-result) para o próximo título aprender com ela.'
      ],
      versions: v.list.map(x => ({ id: x.id, title: x.title, thumbnail: x.thumbnail ? { name: x.thumbnail.name, path: x.thumbnail.path } : null }))
    };
  }

  /** Resultado do teste (o que o Studio mostrou): vencedora e, se houver, a fatia do tempo de exibição de cada versão. */
  function recordResult(id, { winner, shares } = {}, actor) {
    let learned = null, projectId = null, pubCopy = null;
    const res = mutate(actorName(actor), state => {
      const pub = findPub(state, id);
      const v = pub.variants;
      if (!v || v.list.length < 2) fail('INVALID_ARGUMENTS', 'Esta publicação não tem versões em teste.', 400);
      const w = String(winner || '').toUpperCase();
      if (!v.list.some(x => x.id === w)) fail('INVALID_ARGUMENTS', `winner deve ser uma das versões: ${v.list.map(x => x.id).join(', ')}.`, 400, { field: 'winner' });
      let sh = null;
      if (shares !== undefined && shares !== null) {
        if (typeof shares !== 'object') fail('INVALID_ARGUMENTS', 'shares: { A: 52.1, B: 47.9 } (% do tempo de exibição).', 400, { field: 'shares' });
        sh = {};
        for (const x of v.list) if (shares[x.id] !== undefined) { const n = Number(shares[x.id]); if (!(n >= 0 && n <= 100)) fail('INVALID_ARGUMENTS', `shares.${x.id} deve estar entre 0 e 100.`, 400, { field: 'shares' }); sh[x.id] = Math.round(n * 10) / 10; }
        const best = Object.entries(sh).sort((a, b) => b[1] - a[1])[0];
        if (best && best[0] !== w && sh[w] !== undefined && sh[w] < best[1]) fail('INVALID_ARGUMENTS', `A vencedora informada (${w}) tem fatia menor que ${best[0]}. Confira no Studio.`, 400, { field: 'winner' });
      }
      v.status = 'done'; v.winner = w; v.shares = sh; v.endedAt = iso(); v.updatedAt = iso(); v.recordedBy = actorName(actor);
      note(pub, actor, 'ab-result', `vencedora ${w}`);
      projectId = pub.projectId || null;
      pubCopy = JSON.parse(JSON.stringify(pub));
      return { summary: `Teste A/B concluído: vence ${w} (“${v.list.find(x => x.id === w).title}”)`, publication: pubView(pub, state, lookups(), { full: isHuman(actor) }) };
    });
    // aprendizado: proposta (o usuário aceita na lista de preferências) — nunca muda nada sozinho
    if (projectId) {
      try {
        const v = pubCopy.variants, win = v.list.find(x => x.id === v.winner), lose = v.list.filter(x => x.id !== v.winner);
        const fw = featuresOf(win.title), diff = Object.keys(fw).filter(k => typeof fw[k] === 'boolean' && fw[k] && lose.every(l => !featuresOf(l.title)[k]));
        const share = v.shares?.[v.winner] !== undefined ? ` com ${v.shares[v.winner]}% do tempo de exibição` : '';
        const feedback = `Teste A/B no canal: venceu "${win.title}"${win.thumbnail ? ` (miniatura ${win.thumbnail.name})` : ''}${share}, contra ${lose.map(l => `"${l.title}"`).join(' e ')}.${diff.length ? ` Só a vencedora tinha: ${diff.map(k => FEATURE_LABEL[k]).join(', ')}.` : ''}`;
        const entry = require('../direction/editorial-learning').editorialLearning.apply(projectId, { action: 'propose', category: 'narrative', scope: 'user', feedback, origin: { kind: 'ab-test', projectId, publicationId: pubCopy.id, winner: v.winner, shares: v.shares || null } });
        learned = { proposed: true, preferenceId: entry?.entry?.id || entry?.id || null, feedback };
      } catch (err) { learned = { proposed: false, reason: String(err.message || err).slice(0, 160) }; }
    }
    return { ...res, learning: learned || { proposed: false, reason: 'Publicação sem projeto: o resultado fica no histórico de testes.' } };
  }

  /** O que as vencedoras tinham, contra as perdedoras, em todos os testes concluídos (dados deste canal). */
  function history({ limit = 20 } = {}) {
    const state = readState();
    const tests = state.publications.filter(p => p.variants?.status === 'done' && p.variants.winner).sort((a, b) => String(b.variants.endedAt).localeCompare(String(a.variants.endedAt)));
    const rows = tests.slice(0, Math.max(1, Math.min(60, limit))).map(p => {
      const v = p.variants;
      return { publicationId: p.id, projectId: p.projectId || null, endedAt: v.endedAt, winner: v.winner, shares: v.shares || null,
        versions: v.list.map(x => ({ id: x.id, title: x.title, thumbnail: x.thumbnail?.name || null, won: x.id === v.winner, features: featuresOf(x.title) })) };
    });
    const pattern = [];
    for (const k of Object.keys(FEATURE_LABEL)) {
      let wins = 0, winsWith = 0, losers = 0, losersWith = 0, decisive = 0;
      for (const r of rows) {
        const w = r.versions.find(x => x.won), ls = r.versions.filter(x => !x.won);
        wins++; if (w.features[k]) winsWith++;
        for (const l of ls) { losers++; if (l.features[k]) losersWith++; }
        if (w.features[k] !== ls[0]?.features[k]) decisive++;
      }
      if (decisive) pattern.push({ feature: k, label: FEATURE_LABEL[k], winners: wins ? Math.round(winsWith / wins * 100) / 100 : 0, losers: losers ? Math.round(losersWith / losers * 100) / 100 : 0, decisiveTests: decisive });
    }
    const lenW = rows.map(r => r.versions.find(x => x.won).features.length), lenL = rows.flatMap(r => r.versions.filter(x => !x.won).map(x => x.features.length));
    const avg = a => a.length ? Math.round(a.reduce((s, x) => s + x, 0) / a.length) : null;
    return { tests: rows, count: tests.length, patterns: pattern.sort((a, b) => Math.abs(b.winners - b.losers) - Math.abs(a.winners - a.losers)), titleLength: { winners: avg(lenW), losers: avg(lenL) },
      reading: tests.length < 3 ? 'Poucos testes: trate como pista, não como regra.' : 'Padrões de ESTE canal: winners/losers = fração das vencedoras e das perdedoras com o traço; decisiveTests = testes em que o traço separava as versões.' };
  }

  return { setVariants, startTest, recordResult, history, stepsOf };
};

const FEATURE_LABEL = { number: 'número', question: 'pergunta', direct: 'fala com o espectador (você)', caps: 'palavra em CAIXA ALTA', colon: 'dois-pontos ou travessão', negative: 'negação ou erro (nunca, pare, erro)', brackets: 'colchetes ou parênteses' };
function featuresOf(title) {
  const t = String(title || ''), f = t.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  return {
    length: t.length,
    number: /\d/.test(t),
    question: /\?/.test(t),
    direct: /\b(voce|voces|seu|sua|te|you|your)\b/.test(f),
    caps: /\b[A-ZÀ-Ú]{3,}\b/.test(t),
    colon: /[:—–]|\s-\s/.test(t),
    negative: /\b(nunca|jamais|pare|nao faca|erro|erros|never|stop|mistake|wrong)\b/.test(f),
    brackets: /[[\]()]/.test(t)
  };
}
module.exports.featuresOf = featuresOf;
module.exports.FEATURE_LABEL = FEATURE_LABEL;
