#!/usr/bin/env node
'use strict';
/**
 * O que acontece com o projeto quando a gravação dá errado: arquivo da timeline cortado ou zerado (queda de energia),
 * disco cheio no meio da escrita, pasta sem permissão. Roda no mesmo processo, com armazenamento isolado; os erros de
 * disco são injetados (não dá para encher um disco de verdade num teste). Mede três coisas em cada caso: a timeline
 * anterior continua inteira, nada fica para trás na pasta, e a mensagem que chega ao usuário é legível.
 * A régua com o servidor real sendo morto no meio do trabalho é scripts/bench/bench-crash-recovery.js.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-gravacao-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te } = require(path.join(ROOT, 'src/core'));

const results = [];
function check(name, fn) {
  try { fn(); results.push({ name, ok: true }); console.log(`  ok  ${name}`); }
  catch (err) { results.push({ name, ok: false, error: err.message }); console.log(`  !!  ${name}\n      ${String(err.message).split('\n')[0]}`); }
}

/** Projeto com n edições gravadas; devolve o id, o arquivo da timeline e a pasta dela. */
function project(title, edits = 4) {
  const pid = storage.createProject({ title, format: '16:9', resolution: '1080p', fps: 30 }).id;
  for (let i = 0; i < edits; i++) te.applyOperations(pid, [{ type: 'addText', clipId: `t${i}`, text: `Texto ${i}`, start: i, duration: 1 }], { client: 'teste', summary: `edição ${i}` });
  const file = te.getTimelineFilePath(pid);
  return { pid, file, dir: path.dirname(file) };
}
const leftovers = dir => fs.readdirSync(dir).filter(n => /\.tmp$/.test(n));
const onDisk = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const fsError = (code, text) => Object.assign(new Error(`${code}: ${text}`), { code, errno: -1, syscall: 'write' });
/** Troca funções do fs enquanto fn roda (storage.js chama fs.x como propriedade, então o remendo vale lá). */
function withFs(patches, fn) {
  const saved = {};
  for (const k of Object.keys(patches)) { saved[k] = fs[k]; fs[k] = patches[k](saved[k]); }
  try { return fn(); } finally { for (const k of Object.keys(saved)) fs[k] = saved[k]; }
}
const underProject = (p, dir) => typeof p === 'string' && path.resolve(p).toLowerCase().startsWith(path.resolve(dir).toLowerCase());

try {
  check('timeline cortada ao meio (queda no meio da escrita): abre com a revisão anterior', () => {
    const { pid, file } = project('Cortada');
    const full = fs.readFileSync(file);
    fs.writeFileSync(file, full.subarray(0, Math.floor(full.length / 2)));
    const tl = te.getTimeline(pid);
    assert.ok(Array.isArray(tl.clips) && tl.clips.length >= 3, `voltou com ${tl.clips?.length} clipe(s); esperava 3 ou 4`);
    assert.ok(onDisk(file).clips.length === tl.clips.length, 'o arquivo no disco não foi consertado');
    te.applyOperations(pid, [{ type: 'addText', clipId: 'depois', text: 'Depois', start: 9, duration: 1 }], { client: 'teste' });
  });

  check('timeline zerada (0 byte, o clássico da queda de energia): abre com a revisão anterior', () => {
    const { pid, file } = project('Zerada');
    fs.writeFileSync(file, '');
    const tl = te.getTimeline(pid);
    assert.ok(tl.clips.length >= 3, `voltou com ${tl.clips.length} clipe(s)`);
  });

  check('timeline e cópia de segurança estragadas: volta do histórico de revisões, sem perder nada', () => {
    const { pid, file } = project('As duas');
    fs.writeFileSync(file, '{"clips":[');
    fs.writeFileSync(`${file}.bak`, 'lixo');
    const tl = te.getTimeline(pid);
    assert.equal(tl.clips.length, 4, `voltou com ${tl.clips.length} clipe(s); o histórico tinha os 4`);
  });

  check('depois de uma recuperação, fica um aviso para o app mostrar (e ele some ao ser lido)', () => {
    const { pid, file } = project('Aviso');
    fs.writeFileSync(file, '');
    te.getTimeline(pid);
    assert.equal(typeof te.recoveryNotice, 'function', 'o motor não guarda aviso de recuperação');
    const notice = te.recoveryNotice(pid);
    assert.ok(notice && notice.at && notice.message, 'sem aviso depois de recuperar');
    assert.match(notice.message, /recuper|restaur/i);
    te.recoveryNotice(pid, { clear: true });
    assert.equal(te.recoveryNotice(pid), null, 'o aviso não some depois de lido');
  });

  check('disco cheio no meio da gravação: a edição falha, a timeline anterior fica inteira, nada sobra na pasta', () => {
    const { pid, file, dir } = project('Disco cheio');
    const before = fs.readFileSync(file, 'utf8');
    let err = null;
    withFs({
      // escreve metade e falha, como o sistema faz quando o disco enche no meio
      writeFileSync: real => function (target, data, ...rest) {
        if (typeof target === 'number') { fs.writeSync(target, String(data).slice(0, Math.floor(String(data).length / 2))); throw fsError('ENOSPC', 'no space left on device, write'); }
        if (underProject(target, dir) && /\.tmp$/.test(target)) throw fsError('ENOSPC', 'no space left on device, write');
        return real.call(fs, target, data, ...rest);
      }
    }, () => {
      try { te.applyOperations(pid, [{ type: 'addText', clipId: 'x', text: 'Não cabe', start: 20, duration: 1 }], { client: 'teste' }); } catch (e) { err = e; }
    });
    assert.ok(err, 'a edição foi aceita mesmo sem gravar');
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'o arquivo da timeline mudou');
    assert.equal(te.getTimeline(pid).clips.length, 4, 'a timeline em memória ficou diferente da gravada');
    assert.deepEqual(leftovers(dir), [], `sobrou temporário: ${leftovers(dir).join(', ')}`);
    assert.match(err.message, /espaço/i, `mensagem para o usuário: "${err.message}"`);
    assert.doesNotMatch(err.message, /ENOSPC/, `mensagem com código do sistema: "${err.message}"`);
    te.applyOperations(pid, [{ type: 'addText', clipId: 'y', text: 'Agora cabe', start: 21, duration: 1 }], { client: 'teste' });
    assert.equal(te.getTimeline(pid).clips.length, 5, 'depois de liberar espaço a edição não entrou');
  });

  check('pasta sem permissão de gravação: a edição falha com mensagem clara, nada sobra na pasta', () => {
    const { pid, file, dir } = project('Sem permissão');
    const before = fs.readFileSync(file, 'utf8');
    let err = null;
    withFs({
      openSync: real => function (target, flags, ...rest) {
        if (underProject(target, dir) && /w/.test(String(flags || ''))) throw Object.assign(fsError('EPERM', 'operation not permitted, open'), { syscall: 'open' });
        return real.call(fs, target, flags, ...rest);
      }
    }, () => {
      try { te.applyOperations(pid, [{ type: 'addText', clipId: 'x', text: 'Sem permissão', start: 20, duration: 1 }], { client: 'teste' }); } catch (e) { err = e; }
    });
    assert.ok(err, 'a edição foi aceita mesmo sem gravar');
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'o arquivo da timeline mudou');
    assert.deepEqual(leftovers(dir), [], `sobrou temporário: ${leftovers(dir).join(', ')}`);
    assert.match(err.message, /permiss/i, `mensagem para o usuário: "${err.message}"`);
    assert.doesNotMatch(err.message, /EPERM/, `mensagem com código do sistema: "${err.message}"`);
  });

  check('arquivo da timeline marcado como somente leitura (caso real, sem injeção): falha limpa e recupera ao liberar', () => {
    const { pid, file, dir } = project('Somente leitura');
    const before = fs.readFileSync(file, 'utf8');
    fs.chmodSync(file, 0o444);
    let err = null;
    try { te.applyOperations(pid, [{ type: 'addText', clipId: 'x', text: 'Travado', start: 20, duration: 1 }], { client: 'teste' }); } catch (e) { err = e; }
    fs.chmodSync(file, 0o666);
    if (process.platform === 'win32') {
      // no Windows o atributo impede a troca do arquivo; em outros sistemas a troca passa e não há o que medir
      assert.ok(err, 'a edição foi aceita com o arquivo travado');
      assert.equal(fs.readFileSync(file, 'utf8'), before, 'o arquivo da timeline mudou');
      assert.deepEqual(leftovers(dir), [], `sobrou temporário: ${leftovers(dir).join(', ')}`);
      assert.match(err.message, /permiss/i, `mensagem para o usuário: "${err.message}"`);
    }
    te.applyOperations(pid, [{ type: 'addText', clipId: 'y', text: 'Liberado', start: 21, duration: 1 }], { client: 'teste' });
    assert.ok(te.getTimeline(pid).clips.some(c => c.id === 'y'), 'depois de liberar a edição não entrou');
  });

  check('troca do arquivo bloqueada por outro programa (antivírus): a gravação ainda entra e nada sobra', () => {
    const { pid, file, dir } = project('Bloqueado');
    withFs({
      renameSync: real => function (from, to) {
        if (underProject(to, dir) && path.basename(to) === 'timeline.json') throw Object.assign(fsError('EBUSY', 'resource busy or locked, rename'), { syscall: 'rename' });
        return real.call(fs, from, to);
      }
    }, () => te.applyOperations(pid, [{ type: 'addText', clipId: 'x', text: 'Entrou', start: 20, duration: 1 }], { client: 'teste' }));
    assert.equal(onDisk(file).clips.length, 5, 'a edição não chegou ao disco');
    assert.deepEqual(leftovers(dir), [], `sobrou temporário: ${leftovers(dir).join(', ')}`);
  });
} finally {
  // o motor grava o estado mais uma vez ao sair; a limpeza entra depois dele, senão a pasta volta a existir
  process.once('exit', () => { try { fs.rmSync(OUT, { recursive: true, force: true }); } catch { /* fica no temp do sistema */ } });
}

const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length} de ${results.length} casos de gravação se comportam como deviam.`);
if (process.argv.includes('--json')) console.log(JSON.stringify(results));
process.exit(failed.length ? 1 : 0);
