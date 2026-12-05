#!/usr/bin/env node
'use strict';
/**
 * Revisar o que o agente fez: cada revisão da timeline sabe quem a gravou (usuário ou agente, com sessão
 * e app do cliente); as revisões do agente viram sessões; desfazer uma sessão restaura o estado de antes
 * dela (mantendo trechos protegidos atuais), avisa sobre mudanças posteriores e é desfazível.
 * O agente sabe o que o usuário aponta: o "agora" do editor e referências coladas no chat, que seguem a
 * fala depois de cortes. A tela inicial junta o que o agente mudou. Storage temporário.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-agent-review-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te } = require(path.join(ROOT, 'src/core'));
const ctx = require(path.join(ROOT, 'src/core/agent/agent-context'));
const { agentSessions } = require(path.join(ROOT, 'src/core/agent/agent-sessions'));
const { executeMcpTool } = require(path.join(ROOT, 'src/mcp/tools'));

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };
const asAgent = (session, fn, app = 'claude-code') => ctx.run({ transport: 'stdio', clientName: 'stdio-mcp-client', clientApp: app, sessionId: session }, fn);
const marker = (t, label) => ({ type: 'addMarker', time: t, label });
const markers = pid => te.getTimeline(pid).markers.map(m => m.label);

(async () => {
  try {
    const pid = storage.createProject({ title: 'QA revisar agente', resolution: '720p', fps: 30 }).id;

    await check('revisão do usuário fica marcada como dele', async () => {
      te.applyOperations(pid, [marker(1, 'meu')], { client: 'web-ui', summary: 'Marcador meu' });
      const h = te.getHistory(pid)[0];
      assert.equal(h.by?.agent, false);
      assert.equal(te.getTimeline(pid).lastActor.agent, false);
    });

    let baseRevision;
    await check('revisões do agente guardam sessão e app', async () => {
      baseRevision = te.getTimeline(pid).revision;
      asAgent('s1', () => te.applyOperations(pid, [marker(2, 'a1')], { summary: 'Agente: marcador 1' }));
      asAgent('s1', () => te.applyOperations(pid, [marker(3, 'a2')], { summary: 'Agente: marcador 2' }));
      const h = te.getHistory(pid)[0];
      assert.equal(h.by.agent, true);
      assert.equal(h.by.session, 's1');
      assert.equal(h.by.app, 'claude-code');
    });

    await check('sessão agrupa as revisões e mostra o que mudou', async () => {
      const { sessions } = agentSessions.list(pid);
      assert.equal(sessions.length, 1);
      const s = sessions[0];
      assert.equal(s.name, 'Claude Code');
      assert.equal(s.changes, 2);
      assert.deepEqual(s.summaries, ['Agente: marcador 2', 'Agente: marcador 1']);
      assert.equal(s.before.revision, baseRevision);
      assert.equal(s.latest, true);
      assert.equal(s.undoable, true);
      assert.deepEqual(s.later, { user: 0, agent: 0 });
    });

    await check('outra sessão MCP vira outra sessão; edição do usuário depois é contada', async () => {
      te.applyOperations(pid, [marker(4, 'meu2')], { client: 'web-ui' });
      asAgent('s2', () => te.applyOperations(pid, [marker(5, 'b1')], { summary: 'Outro agente' }), 'claude-ai');
      const { sessions } = agentSessions.list(pid);
      assert.equal(sessions.length, 2);
      assert.equal(sessions[0].name, 'Claude');
      assert.equal(sessions[0].latest, true);
      assert.deepEqual(sessions[1].later, { user: 1, agent: 1 });
      assert.equal(sessions[1].latest, false);
    });

    await check('nome genérico do cliente vira "Agente"', async () => {
      assert.equal(agentSessions.displayName({ client: 'stdio-mcp-client' }), 'Agente');
      assert.equal(agentSessions.displayName({ app: 'my-cool_agent' }), 'My Cool Agent');
    });

    await check('desfazer a sessão mais recente volta ao estado de antes e mantém proteções atuais', async () => {
      te.applyOperations(pid, [{ type: 'protectRange', rangeId: 'keep-x', start: 0, end: 1 }], { client: 'web-ui' });
      const before = markers(pid);
      assert.ok(before.includes('b1'));
      // a proteção foi criada depois da sessão s2: conta como mudança posterior do usuário
      const s = agentSessions.list(pid).sessions[0];
      assert.deepEqual(s.later, { user: 1, agent: 0 });
      const r = agentSessions.undo(pid, { sessionId: s.id, expectedRevision: te.getTimeline(pid).revision });
      assert.ok(!markers(pid).includes('b1'));
      assert.ok(markers(pid).includes('meu2'));
      assert.ok(te.getTimeline(pid).protectedRanges.some(p => p.id === 'keep-x'), 'proteção do usuário mantida');
      assert.match(te.getTimeline(pid).lastSummary, /Desfeito o que Claude fez \(1 mudança\)/);
      assert.equal(te.getTimeline(pid).lastActor.agent, false);
      assert.ok(r.session.undone);
      const again = agentSessions.list(pid).sessions.find(x => x.id === s.id);
      assert.equal(again.undoable, false);
      assert.throws(() => agentSessions.undo(pid, { sessionId: s.id }), /já foi desfeita/);
    });

    await check('desfazer a sessão é desfazível (Ctrl+Z)', async () => {
      te.undo(pid, { client: 'web-ui' });
      assert.ok(markers(pid).includes('b1'));
      // Ctrl+Z anulou o desfazer: a sessão volta a ser desfazível
      const back = agentSessions.list(pid).sessions[0];
      assert.equal(back.undone, null);
      assert.equal(back.undoable, true);
      te.redo(pid, { client: 'web-ui' });
      assert.ok(!markers(pid).includes('b1'));
    });

    await check('desfazer com revisão desatualizada é recusado', async () => {
      const s = agentSessions.list(pid).sessions.find(x => x.undoable);
      assert.throws(() => agentSessions.undo(pid, { sessionId: s.id, expectedRevision: 'revision-1' }), e => e.code === 'REVISION_CONFLICT' || /revis/i.test(e.message));
    });

    await check('sessão inexistente responde 404', async () => {
      assert.throws(() => agentSessions.undo(pid, { sessionId: 'as-999' }), e => e.status === 404);
    });

    await check('o agente vê o que o usuário aponta agora (playhead, clipes, trecho marcado)', async () => {
      const { editorFocus } = require(path.join(ROOT, 'src/core/agent/editor-focus'));
      const agent = { clientName: 'agente-teste', transport: 'stdio', scopes: ['read', 'edit'] };
      const unknown = await executeMcpTool('project_get_editor_context', { projectId: pid }, agent);
      assert.equal(unknown.now.view, 'unknown');
      editorFocus.setLive({ view: 'editor', projectId: pid, playhead: 3, clipIds: [], range: null });
      let ctxNow = (await executeMcpTool('project_get_editor_context', {}, agent)).now;
      assert.equal(ctxNow.projectId, pid, 'sem projectId usa o projeto aberto no editor');
      assert.equal(ctxNow.pointing, 'playhead');
      assert.equal(ctxNow.time, 3);
      editorFocus.setLive({ view: 'editor', projectId: pid, playhead: 3, range: { start: 0.5, end: 4, source: 'marks' } });
      ctxNow = (await executeMcpTool('project_get_editor_context', { projectId: pid }, agent)).now;
      assert.equal(ctxNow.pointing, 'trecho marcado (I/O)');
      assert.deepEqual([ctxNow.start, ctxNow.end], [0.5, 4]);
      assert.ok(ctxNow.markers.some(m => m.label === 'a1'), 'marcadores do trecho');
      assert.ok(ctxNow.protected?.some(p => p.start === 0), 'trechos protegidos aparecem');
      editorFocus.setLive({ view: 'home' });
      assert.match((await executeMcpTool('project_get_editor_context', { projectId: pid }, agent)).now.note, /tela inicial/);
    });

    await check('referência copiada segue a fala depois de um corte antes dela', async () => {
      const { editorFocus } = require(path.join(ROOT, 'src/core/agent/editor-focus'));
      const agent = { clientName: 'agente-teste', transport: 'stdio', scopes: ['read', 'edit'] };
      // clipe de vídeo de 20 s começando em 0, mídia de origem a partir de 5 s
      const p3 = storage.createProject({ title: 'QA referência', resolution: '720p', fps: 30 }).id;
      te.applyOperations(p3, [{ type: 'addClip', clipId: 'c-main', trackId: 'v1', mediaName: 'fala.mp4', mediaKind: 'video', start: 0, duration: 20, inPoint: 5, mediaDuration: 60 }], { client: 'web-ui' });
      const made = editorFocus.makeRef(p3, { start: 12, end: 15 });
      assert.match(made.text, /^\[Phanes · QA referência · 0:12\.0–0:15\.0 · .*phanes:proj-[a-z0-9]+@12-15~c-main:17-20\]$/);
      // corta 4 s antes do trecho (ripple): a mesma imagem agora está 4 s antes
      te.applyOperations(p3, [{ type: 'removeTimeRanges', ranges: [{ start: 2, end: 6 }] }], { client: 'web-ui' });
      const r = await executeMcpTool('project_get_editor_context', { ref: `corta isso ${made.text} por favor` }, agent);
      assert.equal(r.project.id, p3, 'o projeto vem da referência');
      const got = r.refs[0];
      assert.equal(got.status, 'moved');
      assert.deepEqual([got.start, got.end], [8, 11]);
      assert.match(got.note, /0:12\.0–0:15\.0/);
      // o trecho inteiro foi cortado: avisa e mantém os tempos originais
      const gone = editorFocus.makeRef(p3, { start: 1, end: 1.5 });
      te.applyOperations(p3, [{ type: 'removeTimeRanges', ranges: [{ start: 0.5, end: 2 }] }], { client: 'web-ui' });
      const g = (await executeMcpTool('project_get_editor_context', { ref: gone.text }, agent)).refs[0];
      assert.equal(g.status, 'cut');
      // texto sem referência
      const none = await executeMcpTool('project_get_editor_context', { projectId: p3, ref: 'nada aqui' }, agent);
      assert.deepEqual(none.refs, []);
    });

    await check('referência de clipe de texto cita o texto', async () => {
      const { editorFocus } = require(path.join(ROOT, 'src/core/agent/editor-focus'));
      te.applyOperations(pid, [{ type: 'addText', clipId: 'txt-qa-title', trackId: 'tx1', text: 'Passo 1 · Abrir', start: 2, duration: 2 }], { client: 'web-ui' });
      const made = editorFocus.makeRef(pid, { clipIds: ['txt-qa-title'] });
      assert.match(made.text, /texto “Passo 1 · Abrir”/);
      assert.match(made.handle, /\+txt-qa-title$/);
      const back = editorFocus.resolveRef(editorFocus.parseRefs(made.text)[0]);
      assert.deepEqual(back.selectedClips, ['txt-qa-title']);
      assert.equal(back.clips.find(c => c.id === 'txt-qa-title').kind, 'texto');
    });

    await check('o prompt antigo de pedidos não existe mais', async () => {
      const { PROMPT_DEFINITIONS } = require(path.join(ROOT, 'src/mcp/prompts'));
      assert.ok(!PROMPT_DEFINITIONS.some(p => p.name === 'atender-pedidos'));
    });

    await check('auditoria marca se quem agiu foi agente ou usuário', async () => {
      const fromAgent = asAgent('s9', () => storage.recordAudit({ tool: 'x', summary: 'agente' }));
      const fromUser = ctx.run({ transport: 'web', clientName: 'web-ui' }, () => storage.recordAudit({ tool: 'x', summary: 'usuário' }));
      const loose = storage.recordAudit({ tool: 'x', summary: 'sem contexto' });
      assert.equal(fromAgent.agent, true);
      assert.equal(fromUser.agent, false);
      assert.equal(loose.agent, null);
    });

    await check('"Precisa de você" mostra o que o agente mudou desde que você abriu', async () => {
      const { hubAttention } = require(path.join(ROOT, 'src/core/agent/hub-attention'));
      const pid2 = storage.createProject({ title: 'QA hub', resolution: '720p', fps: 30 }).id;
      storage.touchProjectOpened(pid2);
      await new Promise(r => setTimeout(r, 20));
      te.applyOperations(pid2, [marker(9, 'base')], { client: 'web-ui' });
      assert.equal(hubAttention.attention().items.filter(i => i.projectId === pid2).length, 0, 'edição sua não aparece');
      asAgent('s10', () => te.applyOperations(pid2, [marker(10, 'ag')], { summary: 'Marcador do agente (mk-abcdef123456)' }));
      const a = hubAttention.attention();
      const ed = a.items.find(i => i.projectId === pid2);
      assert.equal(ed.kind, 'agent');
      assert.equal(ed.title, 'Claude Code editou');
      assert.ok(!/mk-abcdef/.test(ed.detail), 'sem ids internos');
      assert.equal(a.projects[pid2].agent.count, 1);
      // abrir o projeto zera o "editou" (o que já foi visto)
      storage.touchProjectOpened(pid2);
      await new Promise(r => setTimeout(r, 20));
      assert.equal(hubAttention.attention().projects[pid2].agent, null);
    });

    console.log(`\nverify-agent-review: ${passed} verificações ok`);
    process.exit(0);
  } catch (err) {
    console.error(err);
    process.exit(1);
  } finally {
    try { fs.rmSync(OUT, { recursive: true, force: true }); } catch {}
  }
})();
