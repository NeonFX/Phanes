'use strict';
// Verificação completa do projeto (npm run check).
// 1. Sintaxe de todo o JavaScript do projeto ("node --check", sem executar). Os arquivos são encontrados
//    sozinhos: um arquivo novo em server.js, src/, web/editor/js/ ou scripts/ entra sem editar esta lista.
// 2. Os verificadores rápidos, em ordem; cada um roda só se o anterior passou.
// Fica num arquivo porque a linha única do package.json passou do limite do cmd do Windows (8191 caracteres).
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

/** Onde procurar JavaScript nosso. src/assets fica de fora (catálogos e bibliotecas de terceiros), exceto o runtime criativo. */
const SYNTAX_ROOTS = ['server.js', 'src', 'web/editor/js', 'scripts'];
const SYNTAX_SKIP = [/^src\/assets\/(?!creative-runtime\/)/];
const JS_FILE = /\.(c?m?js)$/;

function listJs(rel, out = []) {
  const abs = path.join(ROOT, rel);
  const st = fs.statSync(abs, { throwIfNoEntry: false });
  if (!st) return out;
  if (st.isFile()) {
    if (JS_FILE.test(rel) && !SYNTAX_SKIP.some(re => re.test(rel))) out.push(rel);
    return out;
  }
  for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
    listJs(`${rel}/${ent.name}`, out);
  }
  return out;
}

/** "node --check" em paralelo; devolve as falhas com a saída de erro de cada uma. */
function checkSyntax(files) {
  const limit = Math.max(2, Math.min(16, (os.availableParallelism?.() || os.cpus().length)));
  const failures = [];
  let next = 0;
  return new Promise(resolve => {
    let running = 0;
    const pump = () => {
      if (next >= files.length && running === 0) return resolve(failures);
      while (running < limit && next < files.length) {
        const file = files[next++];
        running++;
        const child = spawn(process.execPath, ['--check', file], { cwd: ROOT, windowsHide: true });
        let err = '';
        child.stderr.on('data', d => { err += d; });
        child.on('close', code => {
          if (code !== 0) failures.push({ file, err: err.trim() });
          running--;
          pump();
        });
      }
    };
    pump();
  });
}

/** [comando, ...argumentos], em ordem. */
const STEPS = [
  ['node', 'scripts/verify/verify-module-graph.js'],
  // .qa fora do git: entradas só pelo manifesto (fixture), saídas em pasta temporária (outDir)
  ['node', 'scripts/verify/verify-qa-layout.js'],
  ['node', '--no-warnings', 'scripts/verify/verify-scrub-frames.js'],
  ['node', 'scripts/verify/verify-editor-modules.js'],
  // Configurações › Sobre (versão, build, avisos por id) e inventário de licenças do instalador
  ['node', 'scripts/verify/verify-about.js'],
  ['node', 'scripts/verify/verify-mix-and-readability.js'],
  ['node', 'scripts/verify/verify-sound-grammar.js'],
  ['node', 'scripts/verify/verify-retention.js'],
  ['npm', 'run', 'ui:typecheck'],
  ['node', 'scripts/verify/verify-publishing.js'],
  ['node', 'scripts/verify/verify-publishing-social.js'],
  ['node', 'scripts/verify/verify-audio-cleanup.js'],
  ['node', 'scripts/verify/verify-transcript-edit.js'],
  ['node', 'scripts/verify/verify-thumbnail-studio.js'],
  ['node', 'scripts/verify/verify-vertical-cuts.js'],
  // FFmpeg criado numa worker: no Windows o spawn trava a thread que chama (~850 ms), o servidor parava a cada trecho
  ['node', 'scripts/verify/verify-off-thread-spawn.js'],
  // cache da descoberta: um "FFmpeg não encontrado" de uma partida lenta não pode ficar valendo 12 h
  ['node', 'scripts/verify/verify-tool-cache.js'],
  // pacote do projeto, duplicar e relinkar: um vídeo de gigabytes copiado ou compactado parava a interface
  ['node', 'scripts/verify/verify-package-async.js'],
  // ferramentas pelo caminho do localizador: o FFmpeg do instalado não está no PATH de quem compra
  ['node', 'scripts/verify/verify-tool-paths.js'],
  // Verificar em Motores (completa, de um componente, diagnóstico) numa worker: parava o servidor 7–10 s
  ['node', 'scripts/verify/verify-dependency-check.js'],
  // nome de exibição da mídia e rótulo automático dos clipes: "20241207_153012.mp4" (Samsung) virava "153012.mp4"
  ['node', 'scripts/verify/verify-media-names.js'],
  // blocos do catálogo sem internet: o render recusa a CDN, então bloco usável só carrega script local
  // (three.min.js vira o three local; raiz com o tamanho de data-width/height, como no HyperFrames)
  ['node', 'scripts/verify/verify-catalog-offline.js'],
  // vídeo HDR (HLG do iPhone, PQ) mapeado para SDR no proxy, nas miniaturas e na exportação: saía apagado, metade da cor
  ['node', 'scripts/verify/verify-hdr.js'],
  // primeiro uso (modelo → legendas → exportação): gancho visível no quadro 0, progresso legível, prévia inteira,
  // exportação em Vídeos\Phanes no app instalado
  ['node', 'scripts/verify/verify-first-use.js'],
  ['node', 'scripts/verify/verify-highlight-clips.js'],
  ['node', 'scripts/verify/verify-burned-captions.js'],
  ['node', 'scripts/verify/verify-parallel-export.js'],
  ['node', 'scripts/verify/verify-export-direct.js'],
  ['node', 'scripts/verify/verify-export-region.js'],
  ['node', 'scripts/verify/verify-export-formats.js'],
  ['node', 'scripts/verify/verify-markers.js'],
  ['node', 'scripts/verify/verify-insert-overwrite.js'],
  ['node', 'scripts/verify/verify-timeline-trim.js'],
  ['node', 'scripts/verify/verify-timeline-scale.js'],
  ['node', 'scripts/verify/verify-library.js'],
  ['node', 'scripts/verify/verify-color-curves.js'],
  ['node', 'scripts/verify/verify-keyframe-graph.js'],
  ['node', 'scripts/verify/verify-sequences.js'],
  ['node', 'scripts/verify/verify-compound-edit.js'],
  ['node', 'scripts/verify/verify-multicam.js'],
  ['node', 'scripts/verify/verify-multicam-auto.js'],
  ['node', 'scripts/verify/verify-clip-derive.js'],
  ['node', 'scripts/verify/verify-lottie-import.js'],
  ['node', 'scripts/verify/verify-timbre-match.js'],
  ['node', 'scripts/verify/verify-visual-search.js'],
  ['node', 'scripts/verify/verify-object-mask.js'],
  ['node', 'scripts/verify/verify-auto-versions.js'],
  ['node', 'scripts/verify/verify-caption-styles.js'],
  ['node', 'scripts/verify/verify-caption-segmenter.js'],
  // confiança: o que acontece com o projeto quando a gravação falha (rápido, no mesmo processo); as réguas com o
  // servidor real sendo morto, o lote de exportações e monitor × arquivo (scripts/bench/) são longas e rodam à mão
  ['node', 'scripts/verify/verify-save-failures.js'],
  // vídeo e áudio entregues em pedaços (as 6 conexões do navegador não ficam presas em mídia parada)
  ['node', 'scripts/verify/verify-media-range.js'],
  ['node', 'scripts/verify/verify-publish-copy.js'],
  ['node', 'scripts/verify/verify-script-markup.js'],
  ['node', 'scripts/verify/verify-production-stage.js'],
  // abertura: partida sem o SDK do MCP e resumo de projetos guardado (com revalidação)
  ['node', 'scripts/verify/verify-startup.js'],
  ['node', 'scripts/verify/verify-audio-mixer.js'],
  ['node', 'scripts/verify/verify-editor-wave.js'],
  ['node', 'scripts/verify/verify-editor-wave-2.js'],
  ['node', 'scripts/verify/verify-editor-wave-3.js'],
  ['node', 'scripts/verify/verify-quick-pack.js'],
  ['node', 'scripts/verify/verify-rotated-media.js'],
  ['node', 'scripts/verify/verify-motion-pro.js'],
  ['node', 'scripts/verify/verify-color-grade.js'],
  ['node', 'scripts/verify/verify-stabilize.js'],
  ['node', 'scripts/verify/verify-emphasis-hook.js'],
  ['node', 'scripts/verify/verify-ab-variants.js'],
  ['node', 'scripts/verify/verify-recipes.js'],
  ['node', 'scripts/verify/verify-motion-studio.js'],
  ['node', 'scripts/verify/verify-agent-review.js'],
  ['node', 'scripts/verify/verify-mcp-surface.js'],
  ['node', 'scripts/verify/verify-brand-templates.js'],
  // conectar o agente em 1 clique: grava só no perfil de teste, preserva o que já existe no arquivo do cliente
  ['node', 'scripts/verify/verify-mcp-install.js'],
  // tradução de legendas é do agente: o Phanes só entrega e aplica (sem tradutor embutido, sem rede)
  ['node', 'scripts/verify/verify-caption-translate.js'],
  // comentários com tempo colados viram marcadores; o pacote de revisão para terceiros foi removido
  ['node', 'scripts/verify/verify-comment-markers.js'],
  // conexão do agente: add-media sem duration, projeto inexistente, sessões /mcp e stdio, cache de ferramentas
  ['node', 'scripts/verify/verify-agent-connection.js'],
  ['node', 'scripts/verify/verify-creative-live.js'],
];

async function main() {
  const started = Date.now();
  const only = process.argv.includes('--syntax-only');

  const files = SYNTAX_ROOTS.flatMap(r => listJs(r)).sort();
  const failures = await checkSyntax(files);
  if (failures.length) {
    for (const f of failures) console.error(`\nSintaxe inválida: ${f.file}\n${f.err}`);
    console.error(`\nFalhou: sintaxe de ${failures.length} de ${files.length} arquivos`);
    process.exit(1);
  }
  console.log(`Sintaxe ok: ${files.length} arquivos em ${((Date.now() - started) / 1000).toFixed(1)} s`);
  if (only) return;

  const took = []; // tempo de cada verificador: os mais lentos saem no fim
  for (const [cmd, ...args] of STEPS) {
    const t0 = Date.now();
    console.log(`\n> ${cmd} ${args.join(' ')}`);
    // npm é um .cmd no Windows e só roda por shell; como uma linha única (os argumentos são fixos, sem entrada externa)
    const r = cmd === 'npm'
      ? spawnSync(`npm ${args.join(' ')}`, { cwd: ROOT, stdio: 'inherit', shell: true })
      : spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit' });
    if (r.status !== 0) {
      console.error(`\nFalhou: ${cmd} ${args.join(' ')}`);
      process.exit(r.status || 1);
    }
    took.push([(Date.now() - t0) / 1000, args[args.length - 1] || cmd]);
  }
  console.log('\nMais lentos:');
  for (const [s, name] of [...took].sort((a, b) => b[0] - a[0]).slice(0, 12)) console.log(`  ${String(Math.round(s)).padStart(4)} s  ${name}`);
  console.log(`\nTudo certo: sintaxe de ${files.length} arquivos e ${STEPS.length} verificadores em ${Math.round((Date.now() - started) / 1000)} s`);
}

main().catch(err => { console.error(err); process.exit(1); });
