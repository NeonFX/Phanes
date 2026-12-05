#!/usr/bin/env node
'use strict';
/**
 * Verificação da integração Chatterbox Multilingual pt-BR SEM baixar nada.
 *
 *  1. Contrato (sempre roda): trava de revisões/hashes, planos com confirmação, configuração por motor, impressão
 *     digital do cache do Qwen inalterada, recibo/identidade, esquema MCP, catálogo e sintaxe dos scripts Python.
 *  2. Ponta a ponta com MOTOR SIMULADO (roda quando existe um Python com torch — por padrão o runtime opcional do
 *     Qwen já instalado, usado só como interpretador): o worker real (src/tts/chatterbox_worker.py) sobe com um
 *     pacote `chatterbox` de mentira e pesos minúsculos gerados na hora. Exercita o protocolo, a receita de carga,
 *     voz embutida, voz de referência, cache de prompt, narração montada, inserção na timeline, a trava contra
 *     pickle (weights_only) e a cobertura do S3Gen.
 *
 * O que isto NÃO prova: a síntese real (qualidade, sotaque, velocidade, VRAM). Isso exige instalar o runtime e os
 * pesos (~3,2 GB + PyTorch) com confirmação do usuário: voice_models setup-runtime/install.
 * Armazenamento temporário; nada toca a instalação real. Uso: node scripts/verify/verify-chatterbox.js
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-chatterbox-'));
// a pasta temporária some também quando a verificação falha (antes só sumia no sucesso e as sobras se acumulavam em %TEMP%); --keep preserva
process.on('exit', () => { if (!process.argv.includes('--keep')) try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {} });
const REAL_QWEN_PYTHON = process.env.CREATIVE_STUDIO_TEST_PYTHON || path.join(process.env.LOCALAPPDATA || '', 'CreativeStudio', 'optional', 'qwen3-tts', 'runtime', 'Scripts', 'python.exe');
process.env.CREATIVE_STUDIO_STORAGE = path.join(TMP, 'storage');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(TMP, 'appdata');
process.env.CREATIVE_STUDIO_TTS_HOME = path.join(TMP, 'qwen-home');
process.env.CREATIVE_STUDIO_CHATTERBOX_HOME = path.join(TMP, 'chatterbox-home');
process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';
process.env.CREATIVE_STUDIO_TTS_VERIFY_TEXT = '0'; // o motor simulado gera um tom, não fala; o laço de tomadas é testado com um conferidor injetado
const ROOT = path.resolve(__dirname, '../..');
const req = p => require(path.join(ROOT, p));
const models = req('src/core/voice/tts-model-manager.js');
const { voiceService: voice, config, segmentText, fingerprintFor } = req('src/core/voice/voice-service.js');
const { ttsProvider, ChatterboxTtsProvider } = req('src/core/voice/tts-provider.js');
const identity = req('src/core/voice/voice-identity.js');
const { storage } = req('src/core/storage.js');
const { mediaService: media } = req('src/core/media/media-service.js');
const { timelineEngine: te } = req('src/core/timeline/timeline-engine.js');
const { executeMcpTool } = req('src/mcp/tools');
const { getToolCapabilities } = req('src/integrations/tool-locator.js');
const ctx = { clientName: 'chatterbox-qa', transport: 'test', scopes: ['read', 'edit'] };
const call = (name, args) => executeMcpTool(name, args, ctx);
const code = async fn => { try { await fn(); return null; } catch (e) { return e.code || e.message; } };

let n = 0;
async function check(name, fn) { const t = Date.now(); const info = await fn(); n++; console.log(`ok ${n} - ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`, info ? JSON.stringify(info) : ''); }

const STUB = String.raw`
"""Motor de mentira para o teste de contrato: mesmas classes e assinaturas que o worker usa do chatterbox.mtl_tts."""
import json
import numpy as np
import soundfile as sf
import torch

SUPPORTED_LANGUAGES = {"pt": "Portuguese"}


class VoiceEncoder(torch.nn.Module):
    def __init__(self):
        super().__init__()
        self.proj = torch.nn.Linear(4, 4)


class T3Config:
    def __init__(self):
        self.text_tokens_dict_size = 704

    @classmethod
    def multilingual(cls):
        c = cls()
        c.text_tokens_dict_size = 2454
        return c


class T3(torch.nn.Module):
    def __init__(self, hp):
        super().__init__()
        self.hp = hp
        self.emb = torch.nn.Embedding(hp.text_tokens_dict_size, 2)


class S3Gen(torch.nn.Module):
    def __init__(self):
        super().__init__()
        self.flow = torch.nn.Linear(3, 3)
        self.vocoder = torch.nn.Linear(3, 3)


class MTLTokenizer:
    def __init__(self, path):
        json.load(open(path, encoding="utf-8"))


class T3Cond:
    def __init__(self, speaker_emb, emotion_adv):
        self.speaker_emb = speaker_emb
        self.emotion_adv = emotion_adv


class Conditionals:
    def __init__(self, t3, gen):
        self.t3 = t3
        self.gen = gen

    def to(self, device):
        return self

    @classmethod
    def load(cls, fpath, map_location="cpu"):
        k = torch.load(fpath, map_location=map_location, weights_only=True)
        return cls(T3Cond(k["speaker_emb"], k["emotion_adv"]), k["gen"])


class ChatterboxMultilingualTTS:
    def __init__(self, t3, s3gen, ve, tokenizer, device, conds=None):
        self.sr = 24000
        self.conds = conds
        self.calls = 0

    def prepare_conditionals(self, wav_fpath, exaggeration=0.5):
        audio, rate = sf.read(wav_fpath, dtype="float32")
        level = float(np.abs(audio).mean())
        self.conds = Conditionals(T3Cond(torch.full((1, 8), level), torch.full((1, 1, 1), float(exaggeration))), {"ref": torch.tensor([level])})

    def generate(self, text, language_id, audio_prompt_path=None, exaggeration=0.5, cfg_weight=0.5, temperature=0.8, repetition_penalty=1.2, min_p=0.05, top_p=1.0):
        assert self.conds is not None and language_id == "pt" and audio_prompt_path is None
        samples = int(self.sr * max(0.4, 0.05 * len(text)))
        t = torch.arange(samples) / self.sr
        pitch = 110 + 400 * float(self.conds.t3.speaker_emb.flatten()[0].abs().clamp(0, 1))
        return (1.2 * torch.sin(2 * torch.pi * pitch * t) * (0.5 + 0.5 * float(exaggeration))).unsqueeze(0)
`;
const MAKE_WEIGHTS = String.raw`
import json, os, sys, torch
from safetensors.torch import save_file
import chatterbox.mtl_tts as m

good, evil, old = sys.argv[1], sys.argv[2], sys.argv[3]
for d in (good, evil, old):
    os.makedirs(d, exist_ok=True)
    torch.save(m.VoiceEncoder().state_dict(), os.path.join(d, "ve.pt"))
    save_file(m.T3(m.T3Config.multilingual()).state_dict(), os.path.join(d, "t3_pt_br.safetensors"))
    state = m.S3Gen().state_dict()
    state["extra.v3_only"] = torch.zeros(1)  # o carregamento oficial é não estrito: chave a mais é tolerada e contada
    torch.save(state, os.path.join(d, "s3gen_v3.pt"))
    torch.save({"speaker_emb": torch.full((1, 8), 0.3), "emotion_adv": torch.full((1, 1, 1), 0.5), "gen": {"ref": torch.zeros(1)}}, os.path.join(d, "conds.pt"))
    json.dump({"model": {}}, open(os.path.join(d, "grapheme_mtl_merged_expanded_v1.json"), "w"))


class Payload:  # um .pt com objeto arbitrário: torch.load só o aceitaria executando pickle
    def __reduce__(self):
        return (os.system, ("echo pickle-executado",))


torch.save({"proj.weight": Payload()}, os.path.join(evil, "ve.pt"))
torch.save({"flow.weight": torch.zeros(3, 3)}, os.path.join(old, "s3gen_v3.pt"))  # motor instalado não bate com os pesos
print("weights ok")
`;

async function contract() {
  await check('trava e planos: dois checkpoints pt-BR com revisões e hashes fixos, sem download sem confirmação', async () => {
    const lock = req('src/assets/tts/chatterbox-checkpoints.json');
    const cb = models.MODELS.filter(m => m.provider === 'chatterbox');
    assert.deepEqual(cb.map(m => [m.id, m.mode]), [['chatterbox-pt-br', 'custom'], ['chatterbox-pt-br-clone', 'clone']]);
    for (const m of cb) {
      assert.match(m.revision, /^[a-f0-9]{40}$/); assert.equal(m.license, 'mit');
      for (const f of m.files) { assert.ok(f.bytes > 0 && (/^[a-f0-9]{64}$/.test(f.sha256 || '') || /^[a-f0-9]{40}$/.test(f.gitOid || '')), `${m.id}/${f.name}: tamanho e hash obrigatórios`); if (f.repo) assert.match(f.revision, /^[a-f0-9]{40}$/); }
      for (const need of ['t3_pt_br.safetensors', 's3gen_v3.pt', 've.pt', 'grapheme_mtl_merged_expanded_v1.json']) assert.ok(m.files.some(f => f.name === need), `${m.id} precisa de ${need}`);
    }
    assert.ok(cb[0].files.some(f => f.name === 'conds.pt') && !cb[1].files.some(f => f.name === 'conds.pt'), 'a voz embutida só existe no checkpoint custom');
    assert.equal(lock.package.license, 'MIT'); assert.equal(models.PROVIDERS.chatterbox.fingerprint, `chatterbox-tts/${lock.package.version}+w3`);
    assert.equal(models.MODELS.filter(m => m.provider === 'qwen3-tts').length, 5, 'os cinco checkpoints do Qwen continuam');
    // raízes separadas; nada instalado neste ambiente temporário
    assert.notEqual(models.rootDir('chatterbox'), models.rootDir('qwen3-tts')); assert.equal(models.runtimeInstalled('chatterbox'), false);
    const plan = models.beginInstall('chatterbox-pt-br');
    assert.equal(plan.code, 'CONFIRMATION_REQUIRED'); assert.equal(plan.plan.downloadBytes, cb[0].bytes); assert.equal(plan.plan.sources.length, 2);
    const rt = models.setupRuntime({ provider: 'chatterbox' });
    assert.equal(rt.code, 'CONFIRMATION_REQUIRED'); assert.match(rt.plan.dependencies, /chatterbox-tts 0\.1\.7/); assert.match(rt.plan.destination, /chatterbox-home/);
    assert.equal(models.setupRuntime({}).plan.destination.includes('qwen-home'), true, 'sem provider o runtime é o do Qwen (comportamento anterior)');
    assert.equal((await models.remove('chatterbox-pt-br', {})).code, 'CONFIRMATION_REQUIRED');
    assert.ok(!fs.existsSync(path.join(models.rootDir('chatterbox'), 'blobs')), 'nenhum arquivo foi baixado');
    return { bytes: cb.map(m => m.bytes), plan: rt.plan.estimatedGB };
  });

  await check('conferência do texto falado: alinhamento, números, sobra no fim e veredito', async () => {
    const f = require('../../src/core/voice/voice-fidelity');
    const heard = (s, step = 0.4) => s.split(' ').map((word, i) => ({ word, start: i * step, end: i * step + 0.3 }));
    // caso medido no motor real: a fala certa seguida de sons inventados → nenhuma palavra errada, sobra cortável
    const tail = f.compare('Como transformar criatividade em resultados com clareza e expressão?', heard('Como transformar criatividade em resultados com clareza e expressão. Há ex-expressão!'));
    assert.deepEqual([tail.errors, tail.tailWords, tail.words], [0, ['ha', 'ex', 'expressao'], 9]);
    const w = f.cutWindow(tail, 6); assert.ok(w && w.from < tail.tailStart && w.to > tail.speechEnd, 'a janela de corte fica entre a última palavra do texto e a sobra');
    // palavras trocadas contam; formas faladas e números por extenso não
    const subs = f.compare('O segredo está no ritmo, 23 vezes pra você, 100% certo.', heard('O segredo está no hit vinte e três vezes para você cem por cento certo'));
    assert.deepEqual(subs.substitutions, [{ expected: 'ritmo', heard: 'hit' }]); assert.equal(subs.errors, 1); assert.deepEqual(subs.tailWords, []);
    assert.deepEqual([f.numberWords(1250), f.numberWords(2024), f.numberWords(100), f.numberWords(16)], ['mil duzentos e cinquenta', 'dois mil e vinte e quatro', 'cem', 'dezesseis']);
    // sem a última palavra não há ponto de corte confiável
    const cutShort = f.compare('um dois três quatro', heard('um dois')); assert.equal(cutShort.errors, 2); assert.equal(f.cutWindow({ ...cutShort, speechEnd: null }, 5), null);
    // cauda longa sem fala (o motor já gerou 36 s para 9 s de texto): corta logo depois do fim
    const long = f.compare('um dois três', heard('um dois três')); assert.ok(f.cutWindow(long, 30).from > long.speechEnd && f.cutWindow(long, long.speechEnd + 0.5) === null);
    const mk = (errors, words, extra = {}) => ({ checked: true, errors, words, tailWords: [], cutAt: null, ...extra });
    assert.deepEqual([f.verdict(mk(0, 9)), f.verdict(mk(1, 9)), f.verdict(mk(2, 24)), f.verdict(mk(5, 24)), f.verdict({ checked: false }), f.verdict(mk(0, 9, { tailWords: ['ha', 'ex'] })), f.verdict(mk(0, 9, { tailWords: ['ha', 'ex'], cutAt: 3.2 }))], ['exact', 'different', 'close', 'different', 'unchecked', 'different', 'exact']);
    assert.equal(f.status('Chinese').available, false, 'idioma sem separação por espaços não é conferido por palavras'); assert.equal(f.status('Portuguese').available, false, 'desligada por variável neste teste');
    const sum = f.summary([{ result: { fidelity: { ...mk(0, 9), attempts: 2, trimmedSeconds: 0.5 } } }, { result: { fidelity: mk(1, 30) } }]);
    assert.deepEqual([sum.checked, sum.verdict, sum.retried, sum.trimmedSeconds, sum.errors], [true, 'close', 1, 0.5, 1]);
    return { casos: 7 };
  });

  await check('configuração por motor: pt-BR apenas, voz embutida, amostragem própria, modo de clonagem único e cache do Qwen intacto', async () => {
    const c = config({ modelId: 'chatterbox-pt-br', sampling: { exaggeration: 0.7, cfg_weight: 0.3 } });
    assert.deepEqual([c.speaker, c.language, c.locale, c.mode], ['Padrao', 'Portuguese', 'pt-BR', 'custom']); assert.deepEqual(c.sampling, { cfg_weight: 0.3, exaggeration: 0.7 });
    const bad = [[{ language: 'English' }, 'TTS_LANGUAGE'], [{ speaker: 'Ryan' }, 'TTS_SPEAKER'], [{ sampling: { top_k: 50 } }, 'TTS_SAMPLING'], [{ sampling: { exaggeration: 5 } }, 'TTS_SAMPLING'], [{ instructions: 'calmo' }, 'TTS_UNSUPPORTED_CONTROL'], [{ cloneMode: 'prompt' }, 'TTS_MODE_CONFLICT']];
    for (const [extra, expected] of bad) assert.equal(await code(() => config({ modelId: 'chatterbox-pt-br', ...extra })), expected, JSON.stringify(extra));
    assert.equal(await code(() => config({ modelId: 'chatterbox-pt-br-clone' })), 'TTS_CONSENT_REQUIRED', 'voz de referência exige perfil autorizado');
    assert.equal(await code(() => config({ modelId: '0.6B-CustomVoice', sampling: { exaggeration: 1 } })), 'TTS_SAMPLING', 'o Qwen não aceita os controles do Chatterbox');
    // a impressão digital do cache do Qwen não pode mudar (áudios já gerados continuam valendo)
    const q = config({ modelId: '0.6B-CustomVoice' });
    const before = crypto.createHash('sha256').update(JSON.stringify({ provider: 'qwen-tts/0.1.1', runtime: models.read(path.join(models.rootDir(), 'runtime-receipt.json'))?.torch, config: q, text: 'Olá.', nonce: null })).digest('hex');
    assert.equal(fingerprintFor(q, 'Olá.'), before); assert.notEqual(fingerprintFor(c, 'Olá.'), before);
    // segmentos: 280 caracteres no Chatterbox (o motor para em ~40 s por chamada), 420 no Qwen
    const long = 'palavra '.repeat(300).trim();
    assert.ok(segmentText(long, models.PROVIDERS.chatterbox.segmentChars).every(s => s.length <= 290)); assert.ok(segmentText(long).some(s => s.length > 300));
    assert.equal(segmentText(long, 280).join(' '), long, 'nenhuma palavra se perde');
    // medido no motor real: frase muito curta sozinha ("Não é.") faz o modelo inventar sons; o Chatterbox reúne as curtas
    const curto = 'Hoje eu vou te mostrar como editar um vídeo inteiro em menos de dez minutos. Parece difícil? Não é. E no fim, você vai ter um resultado profissional, pronto para publicar.';
    const min = models.PROVIDERS.chatterbox.segmentMinChars, packed = segmentText(curto, 280, min);
    assert.ok(min >= 40 && packed.every(s => s.length >= min && s.length <= 280), `nenhum trecho curto sozinho: ${packed.map(s => s.length)}`);
    assert.equal(packed.join(' '), curto); assert.ok(segmentText(curto).some(s => s.length < 20), 'o Qwen segue com uma frase por trecho');
    assert.deepEqual(segmentText('Um.\n\nDois.', 280, min), ['Um.', 'Dois.'], 'parágrafos nunca se misturam');
    return { speaker: c.speaker, segmentChars: models.PROVIDERS.chatterbox.segmentChars };
  });

  await check('recibo e identidade: só um recibo do próprio Chatterbox comprova a execução; recibo do Qwen não vale', async () => {
    const c = config({ modelId: 'chatterbox-pt-br', seed: 7 });
    const ok = { contractVersion: 2, provider: 'chatterbox', fallbackUsed: false, actualModelType: 'chatterbox_multilingual', languageId: 'pt', modelId: c.modelId, revision: c.revision, mode: 'custom', sdkMethod: 'ChatterboxMultilingualTTS.generate', seed: 7, sampling: {}, speaker: 'Padrao', builtinVoice: true };
    assert.equal(identity.matches(ok, c), true);
    for (const patch of [{ fallbackUsed: true }, { provider: 'qwen3-tts' }, { languageId: 'en' }, { seed: 8 }, { speaker: 'Ryan' }, { builtinVoice: false }, { revision: 'x' }, { sdkMethod: 'generate_custom_voice' }, { sampling: { exaggeration: 1 } }]) assert.equal(identity.matches({ ...ok, ...patch }, c), false, JSON.stringify(patch));
    const clone = { ...c, modelId: 'chatterbox-pt-br-clone', mode: 'clone', speaker: undefined, voiceId: 'v1', referenceHash: 'a'.repeat(64), cloneMode: 'prompt', referenceTextHash: null };
    const okClone = { ...ok, modelId: clone.modelId, mode: 'clone', speaker: undefined, builtinVoice: undefined, cloneMode: 'prompt', voiceId: 'v1', referenceHash: 'a'.repeat(64), referenceRead: true, transcriptUsed: false, transcriptHash: null, embeddingElements: 256 };
    assert.equal(identity.matches(okClone, clone), true);
    for (const patch of [{ referenceHash: 'b'.repeat(64) }, { referenceRead: false }, { transcriptUsed: true }, { cloneMode: 'x-vector' }, { embeddingElements: 0 }, { voiceId: 'v2' }]) assert.equal(identity.matches({ ...okClone, ...patch }, clone), false, JSON.stringify(patch));
    // contrato do provedor antes de qualquer processo
    const p = new ChatterboxTtsProvider(), m = models.model('chatterbox-pt-br-clone');
    assert.throws(() => p.validate(m, { language: 'Portuguese', voiceId: 'v1', referencePath: 'x', referenceHash: 'h', cloneMode: 'icl' }), /cloneMode=prompt/);
    assert.throws(() => p.validate(m, { language: 'Portuguese', voiceId: 'v1', referencePath: 'x', referenceHash: 'h', cloneMode: 'prompt', referenceText: 'oi' }), /sem transcrição/);
    assert.throws(() => p.validate(models.model('chatterbox-pt-br'), { language: 'English', speaker: 'Padrao' }), /português/);
    assert.equal(await code(() => ttsProvider.generate('chatterbox-pt-br', { ...c })), 'TTS_MODEL_MISSING', 'sem checkpoint instalado nada é gerado');
  });

  await check('MCP e catálogo: os dois motores aparecem, com runtime e instalação por motor, e o Chatterbox só em português', async () => {
    const { VOICE_TOOL_DEFINITIONS } = req('src/mcp/schemas/voice.js');
    const vm = VOICE_TOOL_DEFINITIONS.find(t => t.name === 'voice_models'), vn = VOICE_TOOL_DEFINITIONS.find(t => t.name === 'voice_narration');
    assert.ok(vm.inputSchema.properties.modelId.enum.includes('chatterbox-pt-br-clone')); assert.deepEqual(vm.inputSchema.properties.provider.enum, ['qwen3-tts', 'chatterbox']);
    assert.ok(vn.inputSchema.properties.cloneMode.enum.includes('prompt')); assert.ok(vn.inputSchema.properties.sampling.properties.exaggeration && vn.inputSchema.properties.sampling.properties.cfg_weight);
    assert.match(vm.description, /Chatterbox Multilingual pt-BR/); assert.match(vm.description, /Perth/);
    const s = await call('voice_models', { action: 'status' });
    assert.deepEqual(s.providers.map(p => p.id), ['qwen3-tts', 'chatterbox']); assert.equal(s.provider, 'qwen3-tts', 'forma anterior da resposta preservada');
    const cb = s.providers[1]; assert.equal(cb.runtime.installed, false); assert.match(cb.notice, /português do Brasil/); assert.match(cb.watermark, /Perth/);
    assert.equal(s.models.filter(m => m.provider === 'chatterbox' && !m.installed && m.runtimeRequired).length, 2);
    assert.equal((await call('voice_models', { action: 'setup-runtime', provider: 'chatterbox' })).code, 'CONFIRMATION_REQUIRED');
    assert.equal((await call('voice_models', { action: 'install', modelId: 'chatterbox-pt-br' })).code, 'CONFIRMATION_REQUIRED');
    assert.equal((await call('voice_models', { action: 'plan', modelId: 'chatterbox-pt-br-clone' })).provider, 'chatterbox');
    const pt = await call('voice_library', { action: 'catalog', language: 'Portuguese' }), en = await call('voice_library', { action: 'catalog', language: 'English' });
    assert.ok(pt.entries.some(e => e.kind === 'official' && e.config.modelId === 'chatterbox-pt-br' && e.id === 'Padrao')); assert.ok(!en.entries.some(e => e.config.modelId === 'chatterbox-pt-br'));
    assert.ok(pt.entries.filter(e => e.kind === 'official' && e.config.modelId === '0.6B-CustomVoice').length === 9, 'vozes do Qwen inalteradas');
    const caps = req('src/mcp/capabilities.js'); void caps;
    const dep = req('src/core/dependency-manager.js'); void dep;
    // sem runtime, a geração para com instrução clara e nada baixa sozinho
    const p = storage.createProject({ name: 'cbx-sem-runtime' });
    const r = await code(() => call('voice_narration', { action: 'generate', projectId: p.id, modelId: 'chatterbox-pt-br', text: 'Olá, mundo.' }));
    assert.equal(r, 'TTS_MODEL_MISSING');
    return { providers: s.providers.length, models: s.models.length };
  });

  await check('scripts Python do worker e do recibo compilam', async () => {
    const candidates = [fs.existsSync(REAL_QWEN_PYTHON) ? REAL_QWEN_PYTHON : null, getToolCapabilities().python?.path].filter(Boolean);
    if (!candidates.length) return { skipped: 'nenhum Python disponível' };
    for (const f of ['chatterbox_worker.py', 'chatterbox_runtime_probe.py']) {
      const r = spawnSync(candidates[0], ['-I', '-c', 'import ast,sys; ast.parse(open(sys.argv[1], encoding="utf-8").read())', path.join(ROOT, 'src', 'tts', f)], { windowsHide: true, encoding: 'utf8' });
      assert.equal(r.status, 0, `${f}: ${r.stderr}`);
    }
    return { python: path.basename(path.dirname(path.dirname(candidates[0]))) };
  });
}

async function simulated() {
  if (!fs.existsSync(REAL_QWEN_PYTHON)) { console.log('# motor simulado: PULADO (nenhum Python com torch; instale o runtime do Qwen ou defina CREATIVE_STUDIO_TEST_PYTHON)'); return false; }
  const stub = path.join(TMP, 'stub'), pkg = path.join(stub, 'chatterbox'), dist = path.join(stub, 'chatterbox_tts-0.1.7.dist-info');
  fs.mkdirSync(pkg, { recursive: true }); fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(pkg, '__init__.py'), ''); fs.writeFileSync(path.join(pkg, 'mtl_tts.py'), STUB);
  fs.writeFileSync(path.join(dist, 'METADATA'), 'Metadata-Version: 2.1\nName: chatterbox-tts\nVersion: 0.1.7\n');
  process.env.PYTHONPATH = stub;
  const rev = models.model('chatterbox-pt-br').revision, dirs = { good: path.join(TMP, 'w', 'good', rev), evil: path.join(TMP, 'w', 'evil', rev), old: path.join(TMP, 'w', 'old', rev) };
  const mk = path.join(TMP, 'make_weights.py'); fs.writeFileSync(mk, MAKE_WEIGHTS);
  const made = spawnSync(REAL_QWEN_PYTHON, [mk, dirs.good, dirs.evil, dirs.old], { windowsHide: true, encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' } });
  if (made.status !== 0) { console.log(`# motor simulado: PULADO (o Python disponível não gerou os pesos de teste: ${String(made.stderr).split('\n').filter(Boolean).pop()})`); return false; }
  // só neste teste: o "runtime" do Chatterbox é o Python acima e o "checkpoint instalado" são os pesos de mentira
  let which = 'good';
  const orig = { pythonPath: models.pythonPath, installed: models.installed, modelDir: models.modelDir, runtimeInstalled: models.runtimeInstalled };
  const isCb = id => models.model(id).provider === 'chatterbox';
  models.pythonPath = id => id === 'chatterbox' ? REAL_QWEN_PYTHON : orig.pythonPath(id);
  models.installed = id => isCb(id) ? true : orig.installed(id);
  models.modelDir = id => isCb(id) ? dirs[which] : orig.modelDir(id);
  models.runtimeInstalled = id => id === 'chatterbox' ? true : orig.runtimeInstalled(id);
  const ff = args => { const r = spawnSync(getToolCapabilities().ffmpeg.path, args, { windowsHide: true, encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); };
  const p = storage.createProject({ name: 'cbx-simulado' }), pid = p.id;
  try {
    let builtin;
    await check('motor simulado · voz embutida: worker real sobe, monta o modelo pela receita oficial, gera e o recibo comprova', async () => {
      const text = 'Olá! Este é um teste de narração em português do Brasil. ' + 'A edição fica pronta mais rápido quando a voz já nasce no idioma certo. '.repeat(6);
      const r = await call('voice_narration', { action: 'generate', projectId: pid, modelId: 'chatterbox-pt-br', device: 'cpu', seed: 11, sampling: { exaggeration: 0.6 }, text });
      await voice.wait();
      const nar = voice.get(pid, r.narration.id); builtin = nar;
      assert.equal(nar.status, 'completed', JSON.stringify(nar.error)); assert.ok(nar.segments.length >= 2 && nar.segments.every(s => s.text.length <= 290), 'trechos de até ~280 caracteres');
      const e = nar.segments[0].result.execution;
      assert.deepEqual([e.provider, e.actualModelType, e.languageId, e.sdkMethod, e.speaker, e.builtinVoice, e.watermark, e.fallbackUsed], ['chatterbox', 'chatterbox_multilingual', 'pt', 'ChatterboxMultilingualTTS.generate', 'Padrao', true, 'perth', false]);
      assert.deepEqual([e.s3genMissingKeys, e.s3genUnexpectedKeys, e.s3genCoverage], [0, 1, 1], 'carga não estrita do S3Gen medida: nada faltando, uma chave a mais');
      assert.equal(e.engineVersion, '0.1.7'); assert.equal(e.possiblyTruncated, false); assert.deepEqual(e.sampling, { exaggeration: 0.6 });
      assert.equal(nar.identity.verified, true); assert.match(nar.identity.label, /chatterbox-pt-br · Padrao · pt-BR/);
      assert.equal(nar.segments[0].result.sampleRate, 24000);
      // ganho de segurança: nenhum trecho sai acima de -1 dBFS, e o ganho aplicado fica registrado
      assert.ok(nar.segments.every(s => s.result.truePeak <= 0.8913 + 1e-4 && s.result.peak <= s.result.truePeak + 1e-6 && s.result.rawTruePeak >= s.result.rawPeak && s.result.rawPeak > 0.9 && s.result.safetyGainDb < 0 && !s.result.clippingRisk), 'o motor simulado passa de -1 dBFS; cada trecho sai em -1 dBFS com o ganho registrado'); assert.ok(nar.duration > 2 && fs.existsSync(media.resolveMediaFile(pid, nar.mediaName)));
      const idx = media.loadIndex(pid)[nar.mediaName].syntheticVoice; assert.equal(idx.provider, 'chatterbox'); assert.equal(idx.inferenceVerified, true);
      // de novo: tudo vem do cache, nenhum processo novo precisa gerar
      const again = await call('voice_narration', { action: 'generate', projectId: pid, modelId: 'chatterbox-pt-br', device: 'cpu', seed: 11, sampling: { exaggeration: 0.6 }, text });
      await voice.wait(); const n2 = voice.get(pid, again.narration.id);
      assert.ok(n2.status === 'completed' && n2.segments.every(s => s.result.cached), 'mesma configuração e texto ⇒ cache');
      const ins = await call('voice_narration', { action: 'insert', projectId: pid, narrationId: nar.id });
      const clips = te.getTimeline(pid).clips.filter(c => ins.clipIds.includes(c.id));
      assert.ok(clips.length === nar.segments.length && clips.every(c => c.syntheticVoice.provider === 'chatterbox' && c.syntheticVoice.speaker === 'Padrao'));
      return { segments: nar.segments.length, seconds: +nar.duration.toFixed(2), loadSeconds: +nar.segments[0].result.loadSeconds.toFixed(2) };
    });

    await check('motor simulado · conferência: tomada diferente do texto é refeita, a melhor fica e a sobra do fim é cortada', async () => {
      const real = require('../../src/core/voice/voice-fidelity'); let asked = 0;
      const ok = (text, d, extra) => ({ checked: true, model: 'teste', heard: text, words: 12, heardWords: 12, errors: 0, substitutions: [], missing: [], extra: [], tailWords: [], tailStart: null, speechEnd: d - 0.5, cutAt: null, ...extra });
      // 1ª tomada: fala outra coisa; 2ª: fala certa com meio segundo de sobra no fim
      voice.fidelity = { ...real, status: () => ({ available: true, model: 'teste' }), verify: async (file, text, { duration }) => (++asked === 1 ? ok('outra coisa', duration, { errors: 9, heardWords: 2, missing: ['x'] }) : ok(text, duration, { tailWords: ['sobra'], tailStart: duration - 0.45, cutAt: +(duration - 0.5).toFixed(3) })) };
      try {
        const text = 'Esta frase existe só para conferir que a segunda tomada substitui a primeira quando a primeira sai errada.';
        const r = await call('voice_narration', { action: 'generate', projectId: pid, modelId: 'chatterbox-pt-br', device: 'cpu', seed: 21, text });
        await voice.wait(); const nar = voice.get(pid, r.narration.id);
        assert.equal(nar.status, 'completed', JSON.stringify(nar.error)); assert.equal(nar.segments.length, 1);
        const res = nar.segments[0].result, fd = res.fidelity;
        assert.deepEqual([asked, fd.attempts, fd.usedAttempt, fd.verdict, res.execution.attempt, res.execution.seed], [2, 2, 1, 'exact', 1, 21], 'duas tomadas; fica a segunda, com a seed pedida no recibo');
        assert.ok(Math.abs(fd.trimmedSeconds - 0.5) < 0.01 && Math.abs(res.untrimmedDuration - res.duration - 0.5) < 0.01, 'meio segundo de sobra cortado');
        const probed = media.loadIndex(pid)[res.mediaName].duration; assert.ok(Math.abs(probed - res.duration) < 0.02, `o arquivo tem a duração cortada (${probed} × ${res.duration})`);
        assert.equal(nar.identity.verified, true, 'a tomada refeita continua com recibo válido'); assert.deepEqual([nar.fidelity.verdict, nar.fidelity.retried], ['exact', 1]);
        const pub = (await call('voice_narration', { action: 'status', projectId: pid, narrationId: nar.id })).narration;
        assert.equal(pub.fidelity.verdict, 'exact'); assert.equal(pub.segments[0].result.fidelity.attempts, 2); assert.equal(pub.segments[0].result.fidelity.heard, text);
        assert.ok(!fs.readdirSync(path.join(process.env.CREATIVE_STUDIO_TTS_HOME, 'cache')).some(x => /\.(alt|tmp|cut)\.wav$|\.raw$|\.heard\./.test(x)), 'nenhuma tomada descartada fica no cache');
        // de novo: o trecho conferido vem do cache, sem gerar nem conferir outra vez
        const again = await call('voice_narration', { action: 'generate', projectId: pid, modelId: 'chatterbox-pt-br', device: 'cpu', seed: 21, text });
        await voice.wait(); assert.ok(voice.get(pid, again.narration.id).segments[0].result.cached && asked === 2, 'cache reaproveita a tomada conferida');
        // quando duas tomadas diferem do texto do mesmo jeito, não insiste numa terceira (provável limite do transcritor)
        asked = 0; voice.fidelity.verify = async (file, t, { duration }) => { asked++; return ok('nome proprio', duration, { errors: 1, substitutions: [{ expected: 'kubernetes', heard: 'cubernetes' }] }); };
        const same = await call('voice_narration', { action: 'generate', projectId: pid, modelId: 'chatterbox-pt-br', device: 'cpu', seed: 22, text: text + ' Com Kubernetes no final para o transcritor errar igual.' });
        await voice.wait(); const n3 = voice.get(pid, same.narration.id);
        assert.deepEqual([n3.status, asked, n3.segments[0].result.fidelity.attempts, n3.segments[0].result.fidelity.usedAttempt], ['completed', 2, 2, 0]);
        return { tomadas: fd.attempts, cortado: fd.trimmedSeconds };
      } finally { delete voice.fidelity; }
    });

    await check('motor simulado · voz de referência: perfil autorizado, modo prompt, referência conferida por hash e prompt reaproveitado', async () => {
      const ref = path.join(TMP, 'referencia.wav');
      ff(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=180:d=4', '-af', 'volume=0.5', '-ac', '1', '-ar', '44100', ref]);
      await media.importLocalMedia(pid, ref, { targetName: 'referencia.wav' });
      assert.equal(await code(() => call('voice_library', { action: 'save', projectId: pid, modelId: 'chatterbox-pt-br-clone', mediaName: 'referencia.wav', name: 'Sem consentimento' })), 'TTS_CONSENT_REQUIRED');
      const saved = await call('voice_library', { action: 'save', projectId: pid, modelId: 'chatterbox-pt-br-clone', mediaName: 'referencia.wav', name: 'Minha voz pt-BR', authorized: true });
      assert.equal(saved.voice.cloneMode, 'prompt'); assert.equal(saved.voice.referenceText, ''); assert.equal(saved.voice.consent.authorized, true);
      const r = await call('voice_narration', { action: 'generate', projectId: pid, modelId: 'chatterbox-pt-br-clone', voiceId: saved.voice.id, device: 'cpu', text: 'Primeira frase com a voz de referência, longa o bastante para ser um trecho sozinha. Segunda frase, também longa, para reaproveitar o prompt que a primeira já preparou.' });
      await voice.wait(); const nar = voice.get(pid, r.narration.id);
      assert.equal(nar.status, 'completed', JSON.stringify(nar.error)); assert.equal(nar.config.cloneMode, 'prompt'); assert.equal(nar.config.referenceTextHash, null);
      assert.equal(nar.segments.length, 2, 'duas frases longas ⇒ dois trechos');
      const [a, b] = nar.segments.map(s => s.result.execution);
      assert.deepEqual([a.cloneMode, a.referenceRead, a.transcriptUsed, a.transcriptHash, a.referenceHash, a.referenceSampleRate], ['prompt', true, false, null, saved.voice.referenceHash, 24000]);
      assert.ok(a.embeddingElements > 0 && a.promptReused === false && b.promptReused === true, 'o prompt da referência é preparado uma vez por job');
      assert.equal(nar.identity.verified, true); assert.match(nar.identity.label, /Minha voz pt-BR · pt-BR · áudio de referência/);
      // a voz de referência muda o áudio de fato (no motor simulado, a altura segue a referência)
      assert.notEqual(nar.segments[0].result.sha256, builtin.segments[0].result.sha256);
      // o mesmo perfil autorizado serve ao outro motor só com o modo dele (nunca "prompt" no Qwen)
      assert.equal(config({ modelId: '0.6B-Base', voiceId: saved.voice.id }).cloneMode, 'x-vector');
      return { cloneMode: a.cloneMode, embedding: a.embeddingElements };
    });

    await check('motor simulado · segurança da carga: .pt com pickle é recusado sem executar, e pesos que não batem com o motor param com erro claro', async () => {
      const c = config({ modelId: 'chatterbox-pt-br' }), reqBase = { ...c, device: 'cpu', jobId: 'j', generationId: 'g', segmentId: 's', text: 'Teste.', outputPath: path.join(TMP, 'x.wav') };
      await ttsProvider.unload(); which = 'evil';
      const evil = await ttsProvider.generate('chatterbox-pt-br', reqBase).then(() => null, e => e);
      assert.equal(evil?.code, 'TTS_CHATTERBOX_LOAD', String(evil?.message)); assert.match(evil.message, /Unpickling|weights_only|Weights only/i);
      assert.ok(!/pickle-executado/.test(ttsProvider.workers.chatterbox.tail), 'o código embutido no arquivo não rodou');
      await ttsProvider.unload(); which = 'old';
      const old = await ttsProvider.generate('chatterbox-pt-br', reqBase).then(() => null, e => e);
      assert.equal(old?.code, 'TTS_CHATTERBOX_S3GEN_MISMATCH', String(old?.message));
      await ttsProvider.unload(); which = 'good';
      assert.equal(await ttsProvider.generate('chatterbox-pt-br', { ...reqBase, text: 'x'.repeat(401) }).then(() => null, e => e.code), 'TTS_TEXT_LIMIT');
      assert.equal(await ttsProvider.generate('chatterbox-pt-br', { ...reqBase, speaker: 'Padrao', language: 'English' }).then(() => null, e => e.code), 'TTS_LANGUAGE');
      await ttsProvider.unload();
      assert.equal(ttsProvider.status().workerPid, null, 'worker encerrado e memória liberada');
    });
    return true;
  } finally { Object.assign(models, orig); ttsProvider.stop(); }
}

(async () => {
  await contract();
  const e2e = await simulated();
  console.log(`\n${n} verificações do Chatterbox pt-BR passaram${e2e ? ' (contrato + motor simulado)' : ' (só contrato)'}. Síntese real não roda aqui (exige runtime e pesos instalados); as medições do motor real estão em docs/guias/CHATTERBOX_PT_BR.md.`);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
  process.exit(0);
})().catch(e => { console.error(`FALHOU: ${e.stack || e.message}`); try { ttsProvider.stop(); } catch {} process.exit(1); });
