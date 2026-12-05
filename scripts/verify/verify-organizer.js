#!/usr/bin/env node
'use strict';
/**
 * Quadro kanban e roteiros: núcleo, ferramentas MCP (kanban_board, script_documents) e escrita entre processos.
 * Roda num storage temporário (CREATIVE_STUDIO_STORAGE); nada do usuário é tocado.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-organizer-'));
process.env.CREATIVE_STUDIO_STORAGE = tmp;
const ROOT = path.resolve(__dirname, '../..');
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`  ok  ${name}`); };
const checkAsync = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };
const throwsCode = (fn, code) => { try { fn(); } catch (err) { assert.strictEqual(err.code, code, `esperava ${code}, veio ${err.code}: ${err.message}`); return err; } assert.fail(`esperava erro ${code}`); };

(async () => {
  try {
    const organizer = require(path.join(ROOT, 'src/core/project/organizer'));
    const { executeMcpTool } = require(path.join(ROOT, 'src/mcp/tools'));
    const { TOOL_DEFINITIONS } = require(path.join(ROOT, 'src/mcp/schemas'));
    const agent = { clientName: 'agente-teste', transport: 'http', scopes: ['read', 'edit'] };
    const call = (tool, args) => executeMcpTool(tool, args, agent);

    check('quadro nasce sem cartões e com colunas estáveis', () => {
      const a = organizer.getBoard(), b = organizer.getBoard();
      assert.strictEqual(a.cardCount, 0);
      assert.deepStrictEqual(a.columns.map(c => c.name), organizer.DEFAULT_COLUMNS);
      assert.deepStrictEqual(a.columns.map(c => c.id), b.columns.map(c => c.id));
      assert.strictEqual(organizer.listScripts().length, 0);
    });

    check('cartões: criar, ordenar, mover entre colunas e reordenar', () => {
      const one = organizer.addCard({ title: 'Vídeo A' }).card, two = organizer.addCard({ title: 'Vídeo B' }).card;
      const top = organizer.addCard({ title: 'Vídeo C', position: 0, labels: ['urgente', 'Urgente'], due: '2026-12-01', checklist: [{ text: 'gravar' }, { text: 'editar', done: true }] }).card;
      assert.deepStrictEqual(organizer.getBoard().columns[0].cards.map(c => c.title), ['Vídeo C', 'Vídeo A', 'Vídeo B']);
      assert.deepStrictEqual(top.labels, ['urgente']);
      assert.strictEqual(top.checklistDone, 1);
      const moved = organizer.moveCard('vídeo a', { column: 'edicao' });
      assert.match(moved.summary, /de Ideias para Edição/);
      organizer.moveCard(two.id, { column: 'Edição', position: 0 });
      const board = organizer.getBoard();
      assert.deepStrictEqual(board.columns.find(c => c.name === 'Edição').cards.map(c => c.title), ['Vídeo B', 'Vídeo A']);
      assert.deepStrictEqual(board.columns[0].cards.map(c => c.position), [0]);
      assert.strictEqual(one.columnId, board.columns[0].id);
    });

    check('cartões: arquivar, restaurar, excluir e erros claros', () => {
      organizer.archiveCard('Vídeo C');
      let board = organizer.getBoard({ includeArchived: true });
      assert.strictEqual(board.archivedCount, 1);
      assert.strictEqual(board.archived[0].title, 'Vídeo C');
      organizer.archiveCard('Vídeo C', false);
      assert.strictEqual(organizer.getBoard().archivedCount, 0);
      throwsCode(() => organizer.moveCard('não existe', { column: 'Roteiro' }), 'CARD_NOT_FOUND');
      throwsCode(() => organizer.moveCard('Vídeo C', { column: 'Nada' }), 'COLUMN_NOT_FOUND');
      throwsCode(() => organizer.addCard({ title: '  ' }), 'INVALID_ARGUMENTS');
      throwsCode(() => organizer.updateCard('Vídeo C', { due: '01/12/2026' }), 'INVALID_ARGUMENTS');
      throwsCode(() => organizer.updateCard('Vídeo C', { projectId: 'proj-inexistente' }), 'PROJECT_NOT_FOUND');
      organizer.addCard({ title: 'Vídeo C' });
      throwsCode(() => organizer.moveCard('Vídeo C', { column: 'Roteiro' }), 'CARD_AMBIGUOUS');
      const dup = organizer.getBoard().columns[0].cards.filter(c => c.title === 'Vídeo C')[1];
      organizer.deleteCard(dup.id);
      assert.strictEqual(organizer.getBoard().cardCount, 3);
    });

    check('colunas: criar, renomear, mover e excluir com realocação', () => {
      organizer.addColumn({ name: 'Revisão', position: 4 });
      throwsCode(() => organizer.addColumn({ name: 'revisao' }), 'COLUMN_EXISTS');
      organizer.renameColumn('Revisão', 'Aprovação');
      organizer.moveColumn('Aprovação', 0);
      assert.strictEqual(organizer.getBoard().columns[0].name, 'Aprovação');
      throwsCode(() => organizer.deleteColumn('Edição'), 'COLUMN_NOT_EMPTY');
      organizer.deleteColumn('Edição', { moveCardsTo: 'Publicado' });
      const board = organizer.getBoard();
      assert.ok(!board.columns.some(c => c.name === 'Edição'));
      assert.deepStrictEqual(board.columns.find(c => c.name === 'Publicado').cards.map(c => c.title), ['Vídeo B', 'Vídeo A']);
      organizer.deleteColumn('Aprovação');
    });

    await checkAsync('etapa final, agenda por período e leitura pelo MCP', async () => {
      assert.deepStrictEqual(organizer.getBoard().columns.map(c => c.done), [false, false, false, true]);
      // quadro gravado antes da marca existir: a última coluna vira a etapa final, uma vez só
      const file = path.join(tmp, 'organizer', 'board.json');
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      raw.columns.forEach(c => { delete c.done; });
      fs.writeFileSync(file, JSON.stringify(raw));
      assert.deepStrictEqual(organizer.getBoard().columns.map(c => c.done), [false, false, false, true]);

      organizer.addCard({ title: 'Publicar tutorial', column: 'Roteiro', due: '2026-03-12', checklist: [{ text: 'capa', done: true }, { text: 'legenda' }] });
      organizer.addCard({ title: 'Gravar bastidores', column: 'Gravação', due: '2026-03-10' });
      organizer.addCard({ title: 'Ideia atrasada', column: 'Ideias', due: '2026-03-01' });
      organizer.updateCard('Vídeo A', { due: '2026-03-02' }); // já está em "Publicado": prazo passado não é atraso
      const week = organizer.getAgenda({ today: '2026-03-10' });
      assert.deepStrictEqual([week.from, week.to, week.today], ['2026-03-10', '2026-03-16', '2026-03-10']);
      assert.deepStrictEqual(week.days.map(d => [d.date, d.weekday, d.cards.map(c => c.title)]),
        [['2026-03-10', 'terça', ['Gravar bastidores']], ['2026-03-12', 'quinta', ['Publicar tutorial']]]);
      assert.strictEqual(week.days[0].today, true);
      assert.deepStrictEqual([week.days[1].cards[0].column, week.days[1].cards[0].done, week.days[1].cards[0].checklistDone, week.days[1].cards[0].checklistTotal], ['Roteiro', false, 1, 2]);
      assert.deepStrictEqual(week.overdue.map(c => c.title), ['Ideia atrasada']);
      assert.deepStrictEqual([week.scheduled, week.pending], [2, 2]);
      const march = organizer.getAgenda({ from: '2026-03-01', to: '2026-03-31', today: '2026-03-10' });
      assert.deepStrictEqual(march.days.map(d => d.date), ['2026-03-01', '2026-03-02', '2026-03-10', '2026-03-12']);
      assert.strictEqual(march.days[1].cards[0].done, true);
      assert.deepStrictEqual([march.scheduled, march.pending], [4, 3]);
      throwsCode(() => organizer.getAgenda({ from: '2026-03-10', to: '2026-03-01' }), 'INVALID_ARGUMENTS');
      throwsCode(() => organizer.getAgenda({ from: '10/03/2026' }), 'INVALID_ARGUMENTS');

      // a marca de etapa final é do usuário: muda por coluna, e o que está nela deixa de contar como atrasado
      throwsCode(() => organizer.updateColumn('Ideias', {}), 'INVALID_ARGUMENTS');
      organizer.updateColumn('Ideias', { done: true });
      assert.strictEqual(organizer.getAgenda({ today: '2026-03-10' }).overdue.length, 0);
      organizer.updateColumn('Ideias', { done: false });
      assert.strictEqual(organizer.getAgenda({ today: '2026-03-10' }).overdue.length, 1);

      const tool = TOOL_DEFINITIONS.find(t => t.name === 'kanban_board');
      assert.ok(['agenda', 'update-column'].every(a => tool.inputSchema.properties.action.enum.includes(a)));
      const read = await executeMcpTool('kanban_board', { action: 'agenda', from: '2026-03-09', to: '2026-03-15' }, { ...agent, scopes: ['read'] });
      assert.deepStrictEqual(read.days.map(d => d.cards[0].title), ['Gravar bastidores', 'Publicar tutorial']);
      await assert.rejects(() => executeMcpTool('kanban_board', { action: 'update-column', column: 'Ideias', done: true }, { ...agent, scopes: ['read'] }), /scope|escopo|permiss/i);
      const marked = await call('kanban_board', { action: 'update-column', column: 'Roteiro', name: 'Roteirizado', done: true });
      assert.deepStrictEqual([marked.column.name, marked.column.done], ['Roteirizado', true]);
      await call('kanban_board', { action: 'update-column', column: 'Roteirizado', name: 'Roteiro', done: false });

      for (const title of ['Publicar tutorial', 'Gravar bastidores', 'Ideia atrasada']) organizer.deleteCard(title);
      organizer.updateCard('Vídeo A', { due: null });
    });

    let scriptId;
    check('roteiros: criar, medir, atualizar com revisão e conflito', () => {
      const body = Array.from({ length: 300 }, (_, i) => `palavra${i}`).join(' ');
      const created = organizer.createScript({ title: 'Como editar com IA', body, tags: ['tutorial'] }, 'teste').script;
      scriptId = created.id;
      assert.strictEqual(created.words, 300);
      assert.strictEqual(created.estimatedSeconds, 120);
      const updated = organizer.updateScript(scriptId, { append: 'Fechamento.', baseRevision: 1 }, 'teste').script;
      assert.strictEqual(updated.revision, 2);
      assert.ok(updated.body.endsWith('\n\nFechamento.'));
      const conflict = throwsCode(() => organizer.updateScript(scriptId, { body: 'outro', baseRevision: 1 }), 'SCRIPT_CONFLICT');
      assert.strictEqual(conflict.currentRevision, 2);
      assert.strictEqual(organizer.getScript('como editar com ia').id, scriptId);
      assert.strictEqual(organizer.getScript(scriptId, { offset: 0, limit: 10 }).bodyTruncated, true);
      assert.strictEqual(organizer.listScripts({ query: 'fechamento' }).length, 1);
      assert.strictEqual(organizer.listScripts({ query: 'zzz' }).length, 0);
    });

    check('roteiros: ligar a cartão, excluir para a lixeira e restaurar', () => {
      const card = organizer.updateCard('Vídeo A', { scriptId }).card;
      assert.strictEqual(card.scriptTitle, 'Como editar com IA');
      const before = organizer.revisions();
      organizer.deleteScript(scriptId);
      assert.strictEqual(organizer.listScripts().length, 0);
      assert.notStrictEqual(organizer.revisions().scripts, before.scripts);
      assert.strictEqual(organizer.getBoard().columns.flatMap(c => c.cards).find(c => c.title === 'Vídeo A').scriptTitle, null);
      organizer.restoreScript(scriptId);
      assert.strictEqual(organizer.listScripts().length, 1);
    });

    await checkAsync('MCP: ferramentas anunciadas e fluxo do agente', async () => {
      for (const name of ['kanban_board', 'script_documents']) assert.ok(TOOL_DEFINITIONS.some(t => t.name === name), `${name} não anunciada`);
      const board = await call('kanban_board', { action: 'get' });
      assert.ok(board.columns.length >= 4);
      const added = await call('kanban_board', { action: 'add-card', title: 'Short da semana', column: 'Roteiro', notes: 'gancho em 2 s' });
      assert.strictEqual(added.ok, true);
      const moved = await call('kanban_board', { action: 'move-card', card: 'Short da semana', column: 'Gravação' });
      assert.match(moved.note, /de Roteiro para Gravação/);
      const need = await call('kanban_board', { action: 'delete-card', card: 'Short da semana' });
      assert.strictEqual(need.code, 'CONFIRMATION_REQUIRED');
      const made = await call('script_documents', { action: 'create', title: 'Roteiro do agente', body: 'Abertura. Desenvolvimento. Fim.' });
      const read = await call('script_documents', { action: 'get', script: made.script.id });
      assert.strictEqual(read.body, 'Abertura. Desenvolvimento. Fim.');
      await call('script_documents', { action: 'append', script: 'Roteiro do agente', text: 'CTA final.', baseRevision: read.revision });
      await call('kanban_board', { action: 'update-card', card: 'Short da semana', scriptId: made.script.id });
      const list = await call('script_documents', { action: 'list' });
      assert.strictEqual(list.total, 2);
      await assert.rejects(() => call('kanban_board', { action: 'move-card', card: 'Short da semana', column: 'Inexistente' }), /Coluna não encontrada/);
      await assert.rejects(() => executeMcpTool('kanban_board', { action: 'add-card', title: 'x' }, { ...agent, scopes: ['read'] }), /scope|escopo|permiss/i);
      const audit = require(path.join(ROOT, 'src/core')).storage.getState().auditLog.filter(a => a.tool === 'kanban_board');
      assert.ok(audit.some(a => /movido de Roteiro para Gravação/.test(a.summary)), 'movimento do agente não entrou na atividade');
    });

    await checkAsync('interface (transporte web) usa o mesmo caminho sem poluir a atividade', async () => {
      const { storage } = require(path.join(ROOT, 'src/core'));
      const before = storage.getState().auditLog.length;
      const r = await executeMcpTool('kanban_board', { action: 'add-card', title: 'Da interface' }, { clientName: 'web-ui', transport: 'web', scopes: ['read', 'edit'] });
      assert.strictEqual(r.ok, true);
      assert.strictEqual(storage.getState().auditLog.length, before);
      assert.strictEqual(organizer.getBoard().lastChange.by, 'web-ui');
    });

    check('outro processo (como o MCP stdio) grava e este processo enxerga', () => {
      const before = organizer.revisions();
      const child = spawnSync(process.execPath, ['-e', `
        const o = require(${JSON.stringify(path.join(ROOT, 'src/core/project/organizer'))});
        o.moveCard('Da interface', { column: 'Publicado' }, 'processo-externo');
        o.createScript({ title: 'Escrito por fora', body: 'texto' }, 'processo-externo');
      `], { env: { ...process.env, CREATIVE_STUDIO_STORAGE: tmp }, encoding: 'utf8' });
      assert.strictEqual(child.status, 0, child.stderr);
      const after = organizer.revisions();
      assert.ok(after.board > before.board);
      assert.notStrictEqual(after.scripts, before.scripts);
      assert.strictEqual(after.boardChange.by, 'processo-externo');
      assert.ok(organizer.getBoard().columns.find(c => c.name === 'Publicado').cards.some(c => c.title === 'Da interface'));
      assert.ok(organizer.listScripts().some(s => s.title === 'Escrito por fora'));
    });

    check('fala x texto: títulos de seção e marcações entre colchetes não contam como fala', () => {
      const body = '# Gancho\n[câmera fechada] Você grava, o agente edita.\n\n# Desenvolvimento\nPrimeiro conecte o agente. [corte]\nDepois descreva o vídeo.\n\n# Fim\nExporte.';
      const s = organizer.createScript({ title: 'Com seções', body }).script;
      assert.strictEqual(s.spokenWords, 14);
      assert.ok(s.words > s.spokenWords);
      assert.deepStrictEqual(s.sections.map(x => `${x.title}:${x.words}`), ['Gancho:5', 'Desenvolvimento:8', 'Fim:1']);
      assert.strictEqual(body.slice(s.sections[1].offset).startsWith('# Desenvolvimento'), true);
      assert.ok(!organizer.spokenText(body).includes('[') && !organizer.spokenText(body).includes('#'));
      assert.deepStrictEqual(organizer.getScript(scriptId).sections, [], 'roteiro sem títulos não tem seções');
    });

    check('pastas: criar, briefing e meta herdados, mover roteiro, excluir pasta', () => {
      const folder = organizer.createFolder({ name: 'Canal de Tecnologia', brief: 'Público iniciante.\nTom direto, sem jargão.', targetSeconds: 60 }).folder;
      assert.ok(folder.brief.includes('\n'), 'o briefing mantém as quebras de linha');
      throwsCode(() => organizer.createFolder({ name: 'canal de tecnologia' }), 'FOLDER_EXISTS');
      const inFolder = organizer.createScript({ title: 'Short 1', body: 'Uma fala curta.', folder: 'canal de tecnologia' }).script;
      assert.strictEqual(inFolder.folderName, 'Canal de Tecnologia');
      assert.strictEqual(inFolder.folderBrief, 'Público iniciante.\nTom direto, sem jargão.');
      assert.strictEqual(inFolder.targetSeconds, 60);
      assert.strictEqual(inFolder.targetSource, 'folder');
      const own = organizer.updateScript(inFolder.id, { targetSeconds: 30 }).script;
      assert.strictEqual(own.targetSource, 'script');
      const before = organizer.getScript(scriptId);
      const moved = organizer.updateScript(scriptId, { folder: folder.id, pinned: true }, 'outra-pessoa');
      assert.match(moved.summary, /movido para a pasta “Canal de Tecnologia”/);
      assert.strictEqual(moved.script.revision, before.revision, 'organizar não muda a revisão do texto');
      assert.strictEqual(moved.script.updatedBy, before.updatedBy, 'organizar não muda quem editou o texto');
      assert.strictEqual(organizer.listScripts({ folder: 'Canal de Tecnologia' }).length, 2);
      assert.strictEqual(organizer.listScripts({ folder: 'Canal de Tecnologia' })[0].id, scriptId, 'fixado vem primeiro');
      assert.ok(organizer.listScripts({ unfiled: true }).every(s => !s.folderId));
      const listing = organizer.listFolders();
      assert.strictEqual(listing.folders[0].scriptCount, 2);
      throwsCode(() => organizer.updateScript(scriptId, { folder: 'Pasta que não existe' }), 'FOLDER_NOT_FOUND');
      organizer.createFolder({ name: 'Clientes' });
      organizer.updateFolder('Clientes', { position: 0, name: 'Clientes 2026' });
      assert.deepStrictEqual(organizer.listFolders().folders.map(f => f.name), ['Clientes 2026', 'Canal de Tecnologia']);
      const gone = organizer.deleteFolder('Canal de Tecnologia');
      assert.strictEqual(gone.scriptsAffected, 2);
      assert.strictEqual(organizer.getScript(scriptId).folderId, null);
      assert.strictEqual(organizer.listScripts().some(s => s.id === inFolder.id), true, 'excluir a pasta não apaga os roteiros');
    });

    check('histórico: outro autor sempre guarda a versão anterior; restaurar volta o texto', () => {
      const made = organizer.createScript({ title: 'Texto do usuário', body: 'Versão escrita pelo usuário.' }, 'web-ui').script;
      organizer.updateScript(made.id, { body: 'Versão escrita pelo usuário, com um ajuste.' }, 'web-ui');
      assert.strictEqual(organizer.listVersions(made.id).total, 0, 'edições seguidas do mesmo autor não enchem o histórico');
      organizer.updateScript(made.id, { body: 'Reescrito pelo agente.' }, 'agente-teste');
      const versions = organizer.listVersions(made.id);
      assert.strictEqual(versions.total, 1);
      assert.strictEqual(versions.versions[0].updatedBy, 'web-ui');
      assert.strictEqual(organizer.getVersion(made.id, versions.versions[0].revision).body, 'Versão escrita pelo usuário, com um ajuste.');
      const back = organizer.restoreVersion(made.id, versions.versions[0].revision, 'web-ui');
      assert.strictEqual(back.script.body, 'Versão escrita pelo usuário, com um ajuste.');
      assert.strictEqual(organizer.listVersions(made.id).total, 2, 'o texto do agente também fica guardado ao restaurar');
      throwsCode(() => organizer.getVersion(made.id, 999), 'VERSION_NOT_FOUND');
      // keepPrevious: o mesmo autor, logo em seguida, ainda assim deixa o texto anterior no histórico
      const own = organizer.createScript({ title: 'Conflito resolvido', body: 'Texto que veio de fora.' }, 'web-ui').script;
      organizer.updateScript(own.id, { body: 'Fico com a minha versão.', baseRevision: own.revision, keepPrevious: true }, 'web-ui');
      const ownVersions = organizer.listVersions(own.id);
      assert.strictEqual(ownVersions.total, 1, 'keepPrevious guarda a versão anterior');
      assert.strictEqual(organizer.getVersion(own.id, ownVersions.versions[0].revision).body, 'Texto que veio de fora.');
    });

    await checkAsync('MCP: pastas, versões e meta de duração', async () => {
      const f = await call('script_documents', { action: 'create-folder', name: 'Série Bastidores', brief: 'Vlogs curtos, primeira pessoa.', targetSeconds: 45 });
      assert.strictEqual(f.ok, true);
      const made = await call('script_documents', { action: 'create', title: 'Bastidores 1', body: '# Abertura\nOi, gente.', folder: 'Série Bastidores' });
      const read = await call('script_documents', { action: 'get', script: made.script.id });
      assert.strictEqual(read.folderBrief, 'Vlogs curtos, primeira pessoa.');
      assert.strictEqual(read.targetSeconds, 45);
      assert.strictEqual(read.sections[0].title, 'Abertura');
      assert.strictEqual((await call('script_documents', { action: 'list', folder: 'Série Bastidores' })).total, 1);
      assert.ok((await call('script_documents', { action: 'folders' })).folders.some(x => x.name === 'Série Bastidores' && x.scriptCount === 1));
      await executeMcpTool('script_documents', { action: 'update', script: made.script.id, body: 'Texto do usuário.' }, { clientName: 'web-ui', transport: 'web', scopes: ['read', 'edit'] });
      await call('script_documents', { action: 'update', script: made.script.id, body: 'Texto do agente.' });
      const versions = await call('script_documents', { action: 'versions', script: made.script.id });
      assert.ok(versions.total >= 1);
      const restored = await call('script_documents', { action: 'restore-version', script: made.script.id, revision: versions.versions[0].revision });
      assert.strictEqual(restored.script.body, 'Texto do usuário.');
      assert.strictEqual((await call('script_documents', { action: 'delete-folder', folder: 'Série Bastidores' })).code, 'CONFIRMATION_REQUIRED');
      await assert.rejects(() => executeMcpTool('script_documents', { action: 'create-folder', name: 'x' }, { ...agent, scopes: ['read'] }), /scope|escopo|permiss/i);
      assert.strictEqual((await executeMcpTool('script_documents', { action: 'folders' }, { ...agent, scopes: ['read'] })).folders.length >= 1, true);
    });

    check('arquivo do quadro ilegível é preservado, não sobrescrito em silêncio', () => {
      const file = path.join(organizer.ROOT_DIR, 'board.json');
      fs.writeFileSync(file, '{ quebrado');
      const board = organizer.getBoard();
      assert.strictEqual(board.cardCount, 0);
      assert.ok(fs.readdirSync(organizer.ROOT_DIR).some(n => n.startsWith('board.corrompido-')));
    });

    console.log(`\nverify-organizer: ${passed} verificações passaram`);
  } finally {
    try { require(path.join(ROOT, 'src/core')).storage.flushOnShutdown?.(); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
