'use strict';
// Real MCP stdio client. No core imports, no auto-approval. Each checkpoint is
// supplied in a separately reviewed JSON file after inspecting the evidence.
const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict'), crypto = require('node:crypto');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const ROOT = path.resolve(__dirname, '../..'), OUT = require('../verify/lib/qa').outDir('professional-production-pilot', { persistent: true }), INPUT = path.join(OUT, 'inputs');
const command = process.argv[2] || 'status', scenario = (process.argv[3] || 'a').toLowerCase();
if (!['a', 'b'].includes(scenario)) throw new Error('Use a or b');
const EVIDENCE = path.join(OUT, scenario), stateFile = path.join(EVIDENCE, 'state.json');
fs.mkdirSync(EVIDENCE, { recursive: true }); fs.mkdirSync(INPUT, { recursive: true });
const env = { ...process.env, CREATIVE_STUDIO_STORAGE: path.join(OUT, 'workspace'), CREATIVE_STUDIO_APPDATA_DIR: path.join(OUT, 'appdata'), CREATIVE_STUDIO_LEGACY_WORKSPACE: path.join(OUT, 'no-legacy'), MCP_CLIENT_NAME: 'professional-pilot-agent' };
const transcript = path.join(EVIDENCE, 'mcp-calls.jsonl');
let client;
async function call(name, args) {
  const start = Date.now(); console.log('MCP', name, args.action || '', args.gate || '');
  const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 660000 });
  const data = JSON.parse(response.content.find(c => c.type === 'text').text);
  fs.appendFileSync(transcript, JSON.stringify({ name, args, result: data, ms: Date.now() - start, imageCount: response.content.filter(c => c.type === 'image').length }) + '\n');
  if (response.isError) throw Object.assign(new Error(data.message), data);
  return data;
}
function prepare() {
  if (scenario === 'a') {
    const source = require('../verify/lib/qa').fixture('editorial/pilot-raw.mp4');
    if (!fs.existsSync(source)) throw new Error('Authorized pilot source missing. Supply a raw 30–60 second recording locally.');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', source, '-t', '54', '-c:v', 'libx264', '-preset', 'fast', '-crf', '16', '-c:a', 'pcm_s16le', '-f', 'matroska', path.join(INPUT, 'talking-source.mkv')], { windowsHide: true });
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', path.join(INPUT, 'talking-source.mkv'), '-c:v', 'copy', '-c:a', 'aac', '-b:a', '256k', path.join(INPUT, 'talking-source.mp4')], { windowsHide: true });
  } else {
    const script = path.join(INPUT, 'narration.ps1'), wav = path.join(INPUT, 'narration.wav');
    const narration = 'Uma gravação começa como um sinal. Antes de cortar, precisamos entender o que foi dito. A transcrição revela as palavras e preserva a intenção. Agora o corte aproxima duas ideias sem engolir as pausas naturais. No final, a revisão confere a continuidade e o áudio. O material muda, mas a intenção fica.';
    fs.writeFileSync(script, `\ufeffAdd-Type -AssemblyName System.Speech\n$speech = New-Object System.Speech.Synthesis.SpeechSynthesizer\n$speech.SelectVoice('Microsoft Maria Desktop')\n$speech.Rate = 1\n$speech.SetOutputToWaveFile('${wav.replace(/'/g, "''")}')\n$speech.Speak('${narration}')\n$speech.Dispose()\n`, 'utf8');
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { windowsHide: true });
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x101923:s=1920x1080:r=30', '-i', wav, '-shortest', '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-c:a', 'aac', '-b:a', '256k', path.join(INPUT, 'explainer-source.mp4')], { windowsHide: true });
    fs.writeFileSync(path.join(INPUT, 'narration.txt'), narration);
  }
  fs.writeFileSync(path.join(INPUT, `${scenario}-provenance.json`), JSON.stringify({ material: scenario === 'a' ? '54s derivative of the existing real Creative Studio screen capture with local Windows TTS narration; no filmed presenter' : 'Original explanation, local Windows Maria TTS and plain color source; abstract illustrative waveform', authorized: 'Task validation on generated workspace QA material', excludes: 'No benchmark or MAX media; A retains previously authorized stock visible inside the recorded UI. No new stock downloads or private project modifications.' }, null, 2));
  console.log('PREPARED', scenario);
}
async function main() {
  if (command === 'prepare') return prepare();
  client = new Client({ name: 'professional-pilot', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, 'src/mcp/stdio.js')], cwd: ROOT, env, stderr: 'pipe' });
  transport.stderr?.on('data', b => fs.appendFileSync(path.join(EVIDENCE, 'server-stderr.log'), b));
  await client.connect(transport);
  try {
    if (command === 'start') {
      if (fs.existsSync(stateFile)) throw new Error('Pilot already started; use status/advance. No overwrite of existing evidence.');
      const tools = await client.listTools(); fs.writeFileSync(path.join(EVIDENCE, 'tool-discovery.json'), JSON.stringify(tools.tools.map(t => ({ name: t.name, description: t.description })), null, 2));
      await call('creative_workflow', { action: 'discover' });
      const project = await call('project_create', { title: `Professional Integration ${scenario.toUpperCase()}`, format: '16:9', resolution: '1080p', fps: 30 });
      const pid = project.project?.id || project.id;
      const source = scenario === 'a' ? 'talking-source.mp4' : 'explainer-source.mp4';
      await call('media_import', { projectId: pid, filePath: path.join(INPUT, source), targetName: source });
      const run = await call('creative_workflow', { action: 'start', projectId: pid, workflowId: scenario === 'a' ? 'professional-talking-head' : 'narrative-explainer', inputs: { mediaName: source, materialType: scenario === 'a' ? 'screen-with-narration' : 'narration', language: 'pt', mode: 'natural', audioProfile: { lufs: -16, truePeak: -1.5 } } });
      fs.writeFileSync(stateFile, JSON.stringify({ pid, runId: run.id }, null, 2));
      fs.writeFileSync(path.join(EVIDENCE, 'run.json'), JSON.stringify(run, null, 2));
      console.log('STARTED', JSON.stringify({ pid, runId: run.id }));
      return;
    }
    const state = JSON.parse(fs.readFileSync(stateFile));
    let run = await call('creative_workflow', { action: 'status', projectId: state.pid, runId: state.runId });
    if (command === 'checkpoint') {
      const decisionFile = process.argv[4];
      if (!decisionFile) throw new Error('Pass the reviewed decision JSON file');
      const decisions = JSON.parse(fs.readFileSync(path.resolve(decisionFile), 'utf8'));
      run = await call('creative_workflow', { action: 'checkpoint', projectId: state.pid, runId: state.runId, expectedVersion: run.version, gate: run.next.gate, decisions });
    } else if (command === 'advance') {
      while (['ready', 'waiting'].includes(run.status)) {
        console.log('STAGE', run.cursor, run.status);
        run = await call('creative_workflow', { action: 'resume', projectId: state.pid, runId: state.runId, expectedVersion: run.version });
        fs.writeFileSync(path.join(EVIDENCE, 'run.json'), JSON.stringify(run, null, 2));
      }
    } else if (command === 'tool') {
      const job = JSON.parse(fs.readFileSync(path.resolve(process.argv[4]), 'utf8'));
      const result = await call(job.name, { projectId: state.pid, ...job.args });
      fs.writeFileSync(path.join(EVIDENCE, 'tool-result.json'), JSON.stringify(result, null, 2));
      run = await call('creative_workflow', { action: 'status', projectId: state.pid, runId: state.runId });
    } else if (command === 'verify') {
      if (run.status !== 'complete') throw new Error('Inspect and approve the delivered MP4 before package verification');
      const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      const sample = scenario === 'a' ? 15 : 8;
      const baseline = await call('timeline_get', { projectId: state.pid });
      const before = await call('render_frame', { projectId: state.pid, time: sample, width: 960, format: 'png' });
      fs.copyFileSync(before.path, path.join(EVIDENCE, 'preview.png'));
      const exportedFrame = path.join(EVIDENCE, 'encoded.png');
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(sample), '-i', run.results.verify.output, '-frames:v', '1', '-vf', 'scale=960:-1', exportedFrame], { windowsHide: true });
      // FFmpeg logs SSIM on stderr; capture explicitly without parsing unrelated logs.
      const { spawnSync } = require('node:child_process');
      const metric = spawnSync('ffmpeg', ['-hide_banner', '-i', before.path, '-i', exportedFrame, '-lavfi', 'ssim', '-f', 'null', '-'], { windowsHide: true, encoding: 'utf8' });
      if (metric.status !== 0) throw new Error(metric.stderr);
      const ssim = Number(/All:([\d.]+)/.exec(metric.stderr)?.[1]); assert(ssim > .96, `Preview/export SSIM ${ssim}`);
      const pack = await call('project_export_package', { projectId: state.pid, mode: 'full', outputPath: path.join(EVIDENCE, 'editable-project.zip'), excludeRestricted: true, overwrite: true });
      const imported = await call('project_import_package', { packagePath: pack.outputPath, conflictPolicy: 'new_project', customTitle: `Reopened Professional ${scenario.toUpperCase()}` });
      const newId = imported.project.id;
      const after = await call('timeline_get', { projectId: newId });
      const fields = t => (t.timeline || t).clips.map(c => ({ id: c.id, type: c.type, mediaName: c.mediaName, compositionId: c.compositionId, start: c.start, duration: c.duration, inPoint: c.inPoint, keyframes: c.keyframes, transform: c.transform, disabled: c.disabled, audio: c.audio, scene: c.scene, style: c.style, component: c.component, params: c.params })).sort((a, b) => a.id.localeCompare(b.id));
      assert.deepEqual(fields(after), fields(baseline));
      const reopenedFrame = await call('render_frame', { projectId: newId, time: sample, width: 960, format: 'png' });
      fs.copyFileSync(reopenedFrame.path, path.join(EVIDENCE, 'reopened.png'));
      assert.equal(hash(before.path), hash(reopenedFrame.path));
      for (const scene of run.results.build.scenes) {
        const comp = await call('creative_composition', { projectId: newId, action: 'get', compositionId: scene.compositionId });
        assert(comp.composition.review?.approved, 'Portable composition approval missing');
        assert.equal(comp.composition.sourceHash, scene.sourceHash);
      }
      assert.equal(run.receipts.filter(r => r.stage === 'rough-cut' && r.tool === 'timeline_apply_operations').length, 1);
      assert.equal(run.receipts.filter(r => r.stage === 'assemble' && r.tool === 'timeline_apply_operations').length, 1);
      fs.writeFileSync(path.join(EVIDENCE, 'roundtrip.json'), JSON.stringify({ ok: true, package: pack.outputPath, packageBytes: pack.bytes, importedProjectId: newId, canonicalClipsUnchanged: true, reopenedFrameHash: hash(reopenedFrame.path), previewExportSsim: ssim, sampleSeconds: sample, workflowRestartsDidNotDuplicateCuts: true, workflowRestartsDidNotDuplicateAssembly: true }, null, 2));
      console.log('PASS canonical timeline, evidence approval, preview/export and portable reopen');
    }
    fs.writeFileSync(path.join(EVIDENCE, 'run.json'), JSON.stringify(run, null, 2));
    console.log('STATE', JSON.stringify({ status: run.status, cursor: run.cursor, version: run.version, next: run.next, error: run.error }));
  } finally { await client.close(); }
}
main().catch(async e => { console.error(e); if (client) await client.close().catch(() => {}); process.exitCode = 1; });
