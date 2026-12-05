'use strict';
/**
 * Fontes de efeitos sonoros profissionais recomendadas + importador de arquivos que o PRÓPRIO usuário
 * baixou da fonte oficial.
 *
 * Licença (lida em 15/11/2026 em sonniss.com/gdc-bundle-license): quem baixa é o licenciado; uso
 * comercial e em vídeos monetizados é permitido sem atribuição; é proibido fornecer os sons como sons
 * (biblioteca, pacote, template, SDK...) a terceiros e usá-los para treinar IA. Por isso o Phanes:
 *   • NÃO embute, hospeda nem baixa esses arquivos — só abre a página oficial;
 *   • importa os zips que o usuário baixou para uma pasta local dele (fora do Git, do instalador e
 *     de pacotes de projeto: a proveniência marca redistribution=false e a exportação de pacote os exclui);
 *   • só mede sinal (loudness, transiente, cauda) — nenhum modelo é treinado com os sons.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { STORAGE_ROOT } = require('../lib/storage-paths');

const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

const SONNISS_LICENSE = {
  name: 'Sonniss GameAudioGDC Bundle License',
  url: 'https://sonniss.com/gdc-bundle-license/',
  summary: [
    'Uso comercial e em vídeos monetizados (YouTube, TikTok, anúncios), sem atribuição.',
    'Quem baixa é o licenciado: cada usuário baixa da página oficial.',
    'Proibido redistribuir os sons como sons (biblioteca, pacote, template, SDK) — vídeos finalizados podem ser publicados normalmente.',
    'Proibido usar para treinar IA.'
  ],
  redistribution: false,
  aiTraining: false
};

const SOURCES = [
  {
    id: 'sonniss-gdc-2026', name: 'Sonniss GDC 2026 — Game Audio Bundle', publisher: 'Sonniss (17 estúdios profissionais)',
    pageUrl: 'https://gdc.sonniss.com/', sizeLabel: '7,47 GB · 347 WAV · 5 zips', parts: 5,
    archive: /^Sonniss\.com-GDC2026-GameAudioBundle(\d+)of5(?: \(\d+\))?\.zip$/i,
    highlights: ['Ultra Transitions & Impacts', 'Bass Drops & Downers 1–3', 'Interface & Infographics', 'UI Interaction / System Feedback', 'Rich Glitch', 'Effective Trailer Booms', 'Cinematic Horn Braams', 'Colossal / Cartoon Impacts', 'Elemental Whooshes and Impacts', 'Paper Foley', 'Antique Typewriter'],
    goodFor: 'Shorts e vídeos de alta retenção: transições, sub-drops, impactos, interface, glitch.', license: SONNISS_LICENSE, recommended: true
  },
  {
    id: 'sonniss-gdc-2024', name: 'Sonniss GDC 2024 — Game Audio Bundle', publisher: 'Sonniss',
    pageUrl: 'https://sonniss.com/gameaudiogdc', sizeLabel: '23,5 GB · 9 zips', parts: 9,
    archive: /^Sonniss\.com-GDC2024-GameAudioBundle(\d+)of9(?: \(\d+\))?\.zip$/i,
    highlights: ['Grande variedade de whooshes, impactos, UI, foley e ambientes'],
    goodFor: 'Variedade: evita repetir os mesmos sons em uma série de vídeos.', license: SONNISS_LICENSE
  }
];

const LIB_ROOT = path.join(STORAGE_ROOT, 'sound-libraries');
const jobs = new Map(); // sourceId → progresso

// No Windows, Downloads/Área de Trabalho podem estar em outro disco ou no OneDrive (Propriedades → Local):
// o caminho real está em "User Shell Folders" (valor REG_EXPAND_SZ, ex.: %USERPROFILE%\Downloads ou D:\Downloads).
let shellDirs = null;
function windowsShellDirs() {
  if (process.platform !== 'win32') return [];
  if (shellDirs) return shellDirs;
  shellDirs = [];
  try {
    const out = require('node:child_process').execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    for (const line of out.split(/\r?\n/)) {
      const m = /^\s*(\{374DE290-123F-4565-9164-39C4925E467B\}|Desktop)\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/i.exec(line);
      if (m) shellDirs.push(m[2].replace(/%([^%]+)%/g, (all, v) => process.env[v] ?? all));
    }
  } catch {}
  return shellDirs;
}

function downloadDirs(extra) {
  const home = os.homedir();
  const dirs = [extra, ...windowsShellDirs(), path.join(home, 'Downloads'), path.join(home, 'Desktop'), path.join(home, 'OneDrive', 'Desktop')].filter(Boolean);
  return [...new Set(dirs.map(d => path.resolve(d)))].filter(d => { try { return fs.statSync(d).isDirectory(); } catch { return false; } });
}

/** Procura os zips oficiais nas pastas de download (não abre nem extrai nada). */
function detect(sourceId, { dir } = {}) {
  const src = SOURCES.find(s => s.id === sourceId); if (!src) fail('SOURCE_UNKNOWN', `Fonte desconhecida: ${sourceId}`);
  const found = new Map();
  for (const d of downloadDirs(dir)) {
    let names = []; try { names = fs.readdirSync(d); } catch {}
    for (const n of names) { const m = src.archive.exec(n); if (m && !found.has(+m[1])) { const f = path.join(d, n); const st = fs.statSync(f); found.set(+m[1], { part: +m[1], file: f, bytes: st.size }); } }
  }
  const parts = [...found.values()].sort((a, b) => a.part - b.part);
  const missing = Array.from({ length: src.parts }, (_, i) => i + 1).filter(i => !found.has(i));
  const target = path.join(LIB_ROOT, src.id);
  return { sourceId: src.id, parts, missing, complete: !missing.length, searched: downloadDirs(dir), installedDir: fs.existsSync(target) ? target : null };
}

function status() {
  const { soundDesignService } = require('./sound-design-service');
  const libs = soundDesignService.libraries();
  return SOURCES.map(s => {
    const lib = libs.find(l => l.sourceId === s.id);
    const d = (() => { try { return detect(s.id); } catch { return null; } })();
    return { ...s, archive: undefined, installed: lib ? { libraryId: lib.id, dir: lib.dir, available: lib.available, sounds: lib.sounds ?? null } : null, downloads: d && { found: d.parts.map(p => p.part), missing: d.missing, complete: d.complete }, job: jobs.get(s.id) || null };
  });
}

function extract(zip, dest) {
  return new Promise((resolve, reject) => {
    // tar do Windows 10+ (bsdtar) lê zip; mesma ferramenta no macOS/Linux
    const p = spawn('tar', ['-xf', zip, '-C', dest], { windowsHide: true });
    let err = ''; p.stderr.on('data', d => { err += d; });
    p.on('error', reject);
    p.on('close', code => code === 0 ? resolve() : reject(new Error(`Falha ao extrair ${path.basename(zip)}: ${err.slice(-300)}`)));
  });
}

/**
 * Importa os zips que o usuário baixou: extrai para a pasta local de bibliotecas, registra com os
 * direitos da licença e indexa (medição de cada som). Assíncrono; acompanhe por status().
 * confirmLicense é obrigatório: o usuário declara que baixou da fonte oficial e aceita a licença.
 */
function importSource(sourceId, { dir, confirmLicense, allowPartial } = {}) {
  const src = SOURCES.find(s => s.id === sourceId); if (!src) fail('SOURCE_UNKNOWN', `Fonte desconhecida: ${sourceId}`);
  if (confirmLicense !== true) fail('LICENSE_CONFIRMATION_REQUIRED', `Confirme que você baixou da página oficial (${src.pageUrl}) e aceita a licença (${src.license.url}).`);
  if (jobs.get(sourceId)?.state === 'running') return { ok: true, job: jobs.get(sourceId) };
  const d = detect(sourceId, { dir });
  if (!d.parts.length) fail('ARCHIVES_NOT_FOUND', `Nenhum zip de ${src.name} encontrado em: ${d.searched.join(', ')}. Baixe em ${src.pageUrl}.`);
  if (!d.complete && !allowPartial) fail('ARCHIVES_INCOMPLETE', `Faltam as partes ${d.missing.join(', ')} de ${src.parts}. Baixe-as ou importe parcialmente (allowPartial).`);
  const dest = path.join(LIB_ROOT, src.id);
  fs.mkdirSync(dest, { recursive: true });
  const job = { sourceId, state: 'running', phase: 'extract', partsDone: 0, parts: d.parts.length, indexed: 0, total: 0, startedAt: new Date().toISOString(), error: null };
  jobs.set(sourceId, job);
  (async () => {
    try {
      for (const p of d.parts) { await extract(p.file, dest); job.partsDone++; }
      job.phase = 'index';
      const { soundDesignService } = require('./sound-design-service');
      const reg = soundDesignService.registerLibrary({ dir: dest, name: src.name, license: `${src.license.name} — ${src.license.summary.join(' ')}`, licenseUrl: src.license.url, sourceUrl: src.pageUrl, sourceId: src.id, redistribution: false, aiTraining: false, confirmRights: true, deferIndex: true });
      await soundDesignService.indexLibraryAsync(reg.library.id, (done, total) => { job.indexed = done; job.total = total; });
      job.state = 'done'; job.phase = 'done'; job.libraryId = reg.library.id; job.finishedAt = new Date().toISOString();
    } catch (e) { job.state = 'failed'; job.error = e.message; }
  })();
  return { ok: true, job, note: 'Os arquivos ficam só nesta máquina, fora do Git, do instalador e de pacotes de projeto.' };
}

module.exports = { SOURCES, SONNISS_LICENSE, LIB_ROOT, status, detect, importSource, job: id => jobs.get(id) || null };
