'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  storage,
  timelineEngine,
  mediaService,
  motionService,
  renderService,
  qaService,
  mediaIntelligenceService,
  creativePlanService,
  productionService
} = require('../../core');
const { getStudioCapabilities } = require('../capabilities');

const RESOURCE_TEMPLATES = [
  {
    uriTemplate: 'studio://workspaces/{workspaceId}/style-guide',
    name: 'Guia de Estilo e Identidade do Workspace',
    description: 'Identidade visual, paleta de cores, regras de ritmo e formato padrão do workspace.',
    mimeType: 'application/json'
  },
  {
    uriTemplate: 'studio://projects/{projectId}/metadata',
    name: 'Metadados e Ficha Editorial do Projeto',
    description: 'Ficha completa de produção, cenas planejadas, gancho, checklists e status.',
    mimeType: 'application/json'
  },
  {
    uriTemplate: 'studio://projects/{projectId}/timeline',
    name: 'Timeline Multicamadas Canônica',
    description: 'Representação estruturada atual da timeline (faixas, clipes, transformações, transições, marcadores e revisão).',
    mimeType: 'application/json'
  },
  {
    uriTemplate: 'studio://projects/{projectId}/selection',
    name: 'Contexto da Seleção Ativa do Editor',
    description: 'Intervalo temporal selecionado pelo usuário, playhead, clipes sobrepostos e histórico recente.',
    mimeType: 'application/json'
  },
  {
    uriTemplate: 'studio://projects/{projectId}/media-manifest',
    name: 'Manifesto de Mídias do Projeto',
    description: 'Lista compacta de arquivos brutos importados com duração, resolução, FPS e codecs.',
    mimeType: 'application/json'
  },
  {
    uriTemplate: 'studio://projects/{projectId}/transcript',
    name: 'Transcrição com Timestamps',
    description: 'Segmentos de fala transcritos ou mapeados acusticamente com tempos de início e fim.',
    mimeType: 'application/json'
  },
  {
    uriTemplate: 'studio://projects/{projectId}/storyboard',
    name: 'Storyboard e Frames Relevantes',
    description: 'Índice de frames extraídos para inspeção visual do conteúdo.',
    mimeType: 'application/json'
  },
  {
    uriTemplate: 'studio://projects/{projectId}/storyboard/{frameFileName}',
    name: 'Imagem de Frame do Storyboard (JPEG)',
    description: 'Retorna o frame visual em base64 (image/jpeg) para clientes MCP multimodais.',
    mimeType: 'image/jpeg'
  },
  {
    uriTemplate: 'studio://projects/{projectId}/scenes-and-silences',
    name: 'Mapa de Cenas e Intervalos de Silêncio',
    description: 'Cortes de cena detectados e segmentos ativos livres de silêncio por arquivo.',
    mimeType: 'application/json'
  },
  {
    uriTemplate: 'studio://projects/{projectId}/waveforms',
    name: 'Resumos e Picos de Waveform',
    description: 'Resumo de amplitude e picos de áudio das mídias do projeto.',
    mimeType: 'application/json'
  },
  {
    uriTemplate: 'studio://projects/{projectId}/production',
    name: 'Estado da Produção por Agente',
    description: 'Fase atual, próximo passo, análise, planos, renders, revisões e arquivos exportados (ponto de retomada).',
    mimeType: 'application/json'
  },
  {
    uriTemplate: 'studio://projects/{projectId}/segments',
    name: 'Índice de Segmentos de Mídia',
    description: 'Primeira página do índice de segmentos analisados (use media_list_segments para filtrar e paginar).',
    mimeType: 'application/json'
  },
  {
    uriTemplate: 'studio://projects/{projectId}/plans',
    name: 'Planos Criativos do Projeto',
    description: 'Planos criativos armazenados, com estado e revisão.',
    mimeType: 'application/json'
  },
  {
    uriTemplate: 'studio://projects/{projectId}/compositions',
    name: 'Biblioteca de Composições Motion 2D/3D do Projeto',
    description: 'Lista de composições criadas e anexadas ao projeto.',
    mimeType: 'application/json'
  },
  {
    uriTemplate: 'studio://projects/{projectId}/qa-report',
    name: 'Relatório Técnico e Estrutural de QA',
    description: 'Diagnóstico determinístico de continuidade, gaps, áudio, legibilidade e sincronia.',
    mimeType: 'application/json'
  },
  {
    uriTemplate: 'studio://projects/{projectId}/exports',
    name: 'Exportações e Jobs Renderizados',
    description: 'Lista de vídeos renderizados (previews e exports finais) disponíveis no projeto.',
    mimeType: 'application/json'
  }
];

function listConcreteResources() {
  const state = storage.getState();
  const resources = [
    {
      uri: 'studio://guide/tier-s',
      name: 'Padrão Tier S (guia de produção)',
      description: 'Como chegar ao nível das referências profissionais: estrutura, visual, movimento, gramática de som por beat, mixagem e antipadrões, com números medidos. Leia antes de produzir.',
      mimeType: 'text/markdown'
    },
    {
      uri: 'studio://capabilities',
      name: 'Capacidades da Plataforma e Motores Locais',
      description: 'Status de FFmpeg, FFprobe, HyperFrames, NVENC, modelos de análise e independência de IA',
      mimeType: 'application/json'
    },
    {
      uri: 'studio://workspaces',
      name: 'Lista de Workspaces',
      description: 'Todos os workspaces configurados no Creative Studio',
      mimeType: 'application/json'
    },
    {
      uri: 'studio://projects',
      name: 'Catálogo de Projetos',
      description: 'Todos os projetos cadastrados na plataforma',
      mimeType: 'application/json'
    },
    {
      uri: 'studio://library',
      name: 'Biblioteca Global (Clips, Assets, Estilos e Prompts)',
      description: 'Acervo reutilizável entre produções',
      mimeType: 'application/json'
    }
  ];

  for (const ws of state.workspaces) {
    resources.push({
      uri: `studio://workspaces/${ws.id}/style-guide`,
      name: `Guia de Estilo — ${ws.name}`,
      description: ws.description,
      mimeType: 'application/json'
    });
  }

  for (const proj of state.projects.slice(0, 15)) {
    resources.push(
      {
        uri: `studio://projects/${proj.id}/metadata`,
        name: `Projeto: ${proj.title} (Metadados)`,
        description: `Ficha editorial (${proj.format}, etapa: ${proj.stage})`,
        mimeType: 'application/json'
      },
      {
        uri: `studio://projects/${proj.id}/timeline`,
        name: `Projeto: ${proj.title} (Timeline)`,
        description: `Timeline multicamadas de ${proj.title}`,
        mimeType: 'application/json'
      },
      {
        uri: `studio://projects/${proj.id}/selection`,
        name: `Projeto: ${proj.title} (Seleção Ativa)`,
        description: `Contexto ativo selecionado no editor para ${proj.title}`,
        mimeType: 'application/json'
      },
      {
        uri: `studio://projects/${proj.id}/qa-report`,
        name: `Projeto: ${proj.title} (Relatório QA)`,
        description: `Relatório de revisão técnica de ${proj.title}`,
        mimeType: 'application/json'
      }
    );
  }

  return resources;
}

async function readResourceByUri(uri) {
  const cleanUri = String(uri || '').trim();

  if (cleanUri === 'studio://guide/tier-s') {
    return { contents: [{ uri: cleanUri, mimeType: 'text/markdown', text: require('../guide').TIER_S_GUIDE }] };
  }

  if (cleanUri === 'studio://capabilities') {
    return {
      contents: [{ uri: cleanUri, mimeType: 'application/json', text: JSON.stringify(getStudioCapabilities(), null, 2) }]
    };
  }

  if (cleanUri === 'studio://workspaces') {
    return {
      contents: [{ uri: cleanUri, mimeType: 'application/json', text: JSON.stringify(storage.listWorkspaces(), null, 2) }]
    };
  }

  if (cleanUri === 'studio://projects') {
    return {
      contents: [{ uri: cleanUri, mimeType: 'application/json', text: JSON.stringify(storage.listProjects(), null, 2) }]
    };
  }

  if (cleanUri === 'studio://library') {
    return {
      contents: [{ uri: cleanUri, mimeType: 'application/json', text: JSON.stringify(storage.getState().library, null, 2) }]
    };
  }

  const wsMatch = /^studio:\/\/workspaces\/([\w.-]+)\/style-guide$/.exec(cleanUri);
  if (wsMatch) {
    const ws = storage.listWorkspaces().find(w => w.id === wsMatch[1]);
    if (!ws) throw new Error(`Workspace não encontrado: ${wsMatch[1]}`);
    return {
      contents: [{ uri: cleanUri, mimeType: 'application/json', text: JSON.stringify({ id: ws.id, name: ws.name, brand: ws.brand, styleGuide: ws.styleGuide }, null, 2) }]
    };
  }

  const frameMatch = /^studio:\/\/projects\/([\w.-]+)\/storyboard\/([\w.-]+\.jpg)$/i.exec(cleanUri);
  if (frameMatch) {
    const [, projectId, frameFileName] = frameMatch;
    const paths = storage.projectPaths(projectId);
    const framePath = path.join(paths.proxies, 'storyboard', path.basename(frameFileName));
    if (!fs.existsSync(framePath)) throw new Error(`Frame de storyboard não encontrado: ${frameFileName}`);
    const b64 = fs.readFileSync(framePath).toString('base64');
    return {
      contents: [{ uri: cleanUri, mimeType: 'image/jpeg', blob: b64 }]
    };
  }

  const projMatch = /^studio:\/\/projects\/([\w.-]+)\/([\w-]+)$/.exec(cleanUri);
  if (projMatch) {
    const [, projectId, resourceKind] = projMatch;
    const project = storage.getProject(projectId);
    if (!project) throw new Error(`Projeto não encontrado: ${projectId}`);
    const paths = storage.projectPaths(projectId);

    switch (resourceKind) {
      case 'metadata':
        return {
          contents: [{ uri: cleanUri, mimeType: 'application/json', text: JSON.stringify(project, null, 2) }]
        };

      case 'timeline':
        return {
          contents: [{ uri: cleanUri, mimeType: 'application/json', text: JSON.stringify(timelineEngine.getTimeline(projectId), null, 2) }]
        };

      case 'selection':
        return {
          contents: [{ uri: cleanUri, mimeType: 'application/json', text: JSON.stringify(timelineEngine.getSelectionContext(projectId), null, 2) }]
        };

      case 'media-manifest': {
        const medias = await mediaService.listMedia(projectId);
        return {
          contents: [{ uri: cleanUri, mimeType: 'application/json', text: JSON.stringify({ projectId, count: medias.length, medias }, null, 2) }]
        };
      }

      case 'transcript': {
        const medias = await mediaService.listMedia(projectId);
        const transcripts = [];
        for (const m of medias) {
          const info = await mediaService.getMediaInfo(projectId, m.name);
          if (info.transcript) {
            transcripts.push({
              mediaName: m.name,
              source: info.transcript.source,
              segments: (info.transcript.segments || []).slice(0, 200)
            });
          }
        }
        return {
          contents: [{ uri: cleanUri, mimeType: 'application/json', text: JSON.stringify({ projectId, transcripts }, null, 2) }]
        };
      }

      case 'storyboard': {
        const sbDir = path.join(paths.proxies, 'storyboard');
        const files = fs.existsSync(sbDir) ? fs.readdirSync(sbDir).filter(f => f.endsWith('.jpg')) : [];
        const items = files.map(f => ({
          fileName: f,
          resourceUri: `studio://projects/${projectId}/storyboard/${f}`,
          httpUrl: `/api/projects/${encodeURIComponent(projectId)}/storyboard/${encodeURIComponent(f)}`
        }));
        return {
          contents: [{ uri: cleanUri, mimeType: 'application/json', text: JSON.stringify({ projectId, frameCount: items.length, frames: items }, null, 2) }]
        };
      }

      case 'scenes-and-silences': {
        const medias = await mediaService.listMedia(projectId);
        const summary = [];
        for (const m of medias) {
          const info = await mediaService.getMediaInfo(projectId, m.name);
          summary.push({
            mediaName: m.name,
            duration: m.duration,
            scenes: info.scenes?.scenes || [],
            silences: info.silences?.silences || [],
            activeSegments: info.silences?.activeSegments || []
          });
        }
        return {
          contents: [{ uri: cleanUri, mimeType: 'application/json', text: JSON.stringify({ projectId, items: summary }, null, 2) }]
        };
      }

      case 'waveforms': {
        const medias = await mediaService.listMedia(projectId);
        const waves = [];
        for (const m of medias) {
          const wfPath = path.join(paths.proxies, `${m.name}.waveform.json`);
          if (fs.existsSync(wfPath)) {
            const wf = JSON.parse(fs.readFileSync(wfPath, 'utf8'));
            waves.push({
              mediaName: m.name,
              samplesPerSecond: wf.samplesPerSecond,
              summary: wf.summary,
              peaksPreview: (wf.peaks || []).slice(0, 120)
            });
          }
        }
        return {
          contents: [{ uri: cleanUri, mimeType: 'application/json', text: JSON.stringify({ projectId, waveforms: waves }, null, 2) }]
        };
      }

      case 'production':
        return { contents: [{ uri: cleanUri, mimeType: 'application/json', text: JSON.stringify(await productionService.status(projectId), null, 2) }] };

      case 'segments':
        return { contents: [{ uri: cleanUri, mimeType: 'application/json', text: JSON.stringify(mediaIntelligenceService.listSegments(projectId, { limit: 100 }), null, 2) }] };

      case 'plans':
        return { contents: [{ uri: cleanUri, mimeType: 'application/json', text: JSON.stringify({ projectId, plans: creativePlanService.list(projectId) }, null, 2) }] };

      case 'compositions':
        return {
          contents: [{ uri: cleanUri, mimeType: 'application/json', text: JSON.stringify({ projectId, compositions: motionService.listCompositions(projectId) }, null, 2) }]
        };

      case 'qa-report': {
        const report = await qaService.getReport(projectId);
        return {
          contents: [{ uri: cleanUri, mimeType: 'application/json', text: JSON.stringify(report, null, 2) }]
        };
      }

      case 'exports': {
        const jobs = renderService.listJobs(projectId);
        const files = fs.existsSync(paths.exports) ? fs.readdirSync(paths.exports).filter(f => f.endsWith('.mp4')) : [];
        return {
          contents: [{ uri: cleanUri, mimeType: 'application/json', text: JSON.stringify({ projectId, exportedFiles: files, jobs }, null, 2) }]
        };
      }
    }
  }

  throw new Error(`Recurso MCP desconhecido: ${cleanUri}`);
}

module.exports = {
  RESOURCE_TEMPLATES,
  listConcreteResources,
  readResourceByUri
};
