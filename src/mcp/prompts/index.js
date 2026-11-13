'use strict';

/** Prompt de referência da produção autônoma (o mesmo texto está em docs/AGENT_VIDEO_PRODUCTION.md). */
const AUTONOMOUS_PRODUCTION_PROMPT = (pid, brief, cycles) => `Você está conectado ao Creative Studio por MCP. Sua tarefa é produzir um vídeo completo no projeto "${pid}" a partir das gravações brutas, usando apenas as ferramentas MCP. O Creative Studio mede, guarda e executa; as decisões editoriais são suas.
Briefing: ${brief}

Regras
- Só use mídias, segmentos e timecodes que as ferramentas devolveram. Nunca invente arquivos nem tempos.
- Um plano em JSON não é o vídeo. O trabalho termina quando render_export conclui e qa_analyze_export confirma um arquivo válido.
- Prefira operações em lote e respostas compactas: pagine listas, peça intervalos, use "severity" nas revisões.
- Informe expectedRevision ao editar a timeline; em conflito, leia a timeline de novo antes de repetir.
- Em caso de dúvida sobre o estado (ou ao retomar uma sessão), chame production_get_status.

Etapas
A. Conhecer: production_get_status, project_get, media_list, timeline_get.
B. Analisar: media_analyze_project (acompanhe com media_get_analysis_status). Depois explore com media_list_segments, media_get_storyboard (imagem), media_get_transcript_range, media_search_transcript, media_get_audio_events e media_get_visual_events. Registre sua leitura com media_tag_segments (tags, descrição, papel narrativo).
C. Planejar: creative_plan_create com objetivo, público, formato e duração, estrutura narrativa (beats com itens: segmentId ou mediaName+start+end), cortes (removeRanges, trimPauses), B-roll, títulos, legendas, música e justificativas. Valide com creative_plan_validate e corrija com creative_plan_update até não haver erros.
D. Montar: creative_plan_apply (clearTimeline=true para montar do zero). A revisão anterior fica como snapshot.
E. Refinar: timeline_apply_operations e as demais tools de timeline para ritmo, enquadramento, transições, textos e áudio.
F. Revisar (até ${cycles} ciclos): qa_analyze_project (reviewCycle=true), render_frame com "times" para ver quadros-chave, render_preview com "range" para trechos curtos e qa_analyze_export (jobId) para inspecionar o arquivo. Corrija os problemas em lote. Ao atingir o limite de ciclos, corrija só erros bloqueantes.
G. Exportar: render_export, acompanhe com render_get_status, confirme com qa_analyze_export (reviewCycle=false) e encerre com production_get_status. Relate: arquivo final, duração, plano aplicado, revisões feitas e pendências conhecidas.`;

const PROMPT_DEFINITIONS = [
  {
    name: 'autonomous-video-production',
    description: 'Fluxo completo de produção autônoma: analisar as gravações, planejar a narrativa, montar a timeline, revisar e exportar o vídeo final — tudo por ferramentas MCP.',
    arguments: [
      { name: 'projectId', description: 'ID do projeto no Creative Studio', required: true },
      { name: 'creativeBrief', description: 'Objetivo, público, formato e duração desejados', required: false },
      { name: 'maxReviewCycles', description: 'Limite de ciclos de revisão (padrão 2)', required: false }
    ]
  },
  {
    name: 'youtube-narrative-edit',
    description: 'Fluxo completo para editar um vídeo narrativo de YouTube (5–15 min) usando as ferramentas MCP do Creative Studio.',
    arguments: [
      { name: 'projectId', description: 'ID do projeto no Creative Studio', required: true },
      { name: 'creativeBrief', description: 'Instrução criativa do usuário', required: false }
    ]
  },
  {
    name: 'cinematic-trailer-cut',
    description: 'Fluxo para construir um trailer cinematográfico de 30–60s sincronizado com batidas musicais e motion graphics 3D.',
    arguments: [
      { name: 'projectId', description: 'ID do projeto no Creative Studio', required: true },
      { name: 'targetDuration', description: 'Duração desejada em segundos (ex.: 45)', required: false }
    ]
  },
  {
    name: 'contextual-selection-edit',
    description: 'Fluxo para modificar apenas o trecho selecionado pelo usuário na timeline (project_get_editor_context).',
    arguments: [
      { name: 'projectId', description: 'ID do projeto', required: false },
      { name: 'instruction', description: 'Pedido de alteração para o trecho selecionado', required: true }
    ]
  }
];

function getPromptByName(name, args = {}) {
  const pid = args.projectId || '<projectId>';
  if (name === 'autonomous-video-production') {
    return {
      description: 'Produção autônoma de vídeo via Creative Studio MCP',
      messages: [{ role: 'user', content: { type: 'text', text: AUTONOMOUS_PRODUCTION_PROMPT(pid, args.creativeBrief || 'Vídeo claro e bem ritmado com o melhor do material disponível.', Number(args.maxReviewCycles) > 0 ? Number(args.maxReviewCycles) : 2) } }]
    };
  }
  if (name === 'youtube-narrative-edit') {
    return {
      description: 'Edição narrativa completa via Creative Studio MCP',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Você está conectado ao Creative Studio MCP. Edite o projeto "${pid}".\nBriefing: ${args.creativeBrief || 'Narrativa envolvente, cortes sem silêncio, B-roll contextual, animações 2D/3D justificadas, legendas legíveis e trilha com ducking.'}\n\nSiga estas etapas usando as ferramentas MCP:\n1. Chame production_get_status e media_analyze_project para montar o índice de segmentos (cenas, silêncios, pausas e transcrição).\n2. Explore com media_list_segments, media_get_storyboard e media_get_transcript_range.\n3. Descreva a narrativa em creative_plan_create, valide com creative_plan_validate e monte a timeline com creative_plan_apply (fala na faixa v1, planos de apoio como B-roll); ajuste com timeline_apply_operations.\n4. Crie composições visuais 2D/3D com motion_create_composition e anexe-as com motion_attach_to_timeline.\n5. Adicione legendas com timeline_add_captions e configure o ducking musical com audio_configure_ducking.\n6. Dispare render_preview (waitForCompletion=true) e execute qa_analyze_export para verificar possíveis problemas técnicos antes do render_export final.`
          }
        }
      ]
    };
  }

  if (name === 'cinematic-trailer-cut') {
    return {
      description: 'Produção de trailer cinematográfico via Creative Studio MCP',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Produza um trailer cinematográfico de ${args.targetDuration || 45}s no projeto "${pid}" usando o Creative Studio MCP:\n1. Analise as cenas visuais com media_detect_scenes e os picos da trilha sonora com audio_detect_beats (addMarkersToTimeline=true).\n2. Monte uma progressão de tensão (Impacto Inicial → Escalada → Clímax → Assinatura) na timeline com timeline_apply_operations, alinhando cortes e transições (fade/dissolve/zoom) aos marcadores de batida.\n3. Crie o título cinematográfico e o endcard com motion_create_composition (template: "cinematic-title") e anexe com motion_attach_to_timeline.\n4. Renderize e valide com qa_analyze_export.`
          }
        }
      ]
    };
  }

  if (name === 'contextual-selection-edit') {
    return {
      description: 'Edição contextual de trecho selecionado na timeline',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Consulte project_get_editor_context${args.projectId ? ` para o projeto "${args.projectId}"` : ''} para identificar o intervalo selecionado pelo usuário na timeline e os clipes envolvidos.\nExecute a seguinte modificação solicitada pelo usuário apenas sobre esse contexto, informando expectedRevision em timeline_apply_operations:\n"${args.instruction || 'Refinar trecho selecionado'}"`
          }
        }
      ]
    };
  }

  throw new Error(`Prompt MCP não encontrado: ${name}`);
}

module.exports = {
  PROMPT_DEFINITIONS,
  AUTONOMOUS_PRODUCTION_PROMPT,
  getPromptByName
};
