# Phanes como centro criativo: mapa das ferramentas

Levantamento de 2026-11-28, feito sobre `src/mcp` no estado atual da árvore, incluindo o que ainda não tem commit.

A direção: uma IA edita sozinha, e qualquer agente se conecta ao MCP do Phanes e tem acesso a todas as capacidades dele.

## Andamento

**Itens 1 e 2 feitos em 2026-11-28** (consolidação e organização por área):
- A lista pública caiu de 161 ferramentas (~240 KB, ~69 mil tokens) para **45 (~107 KB, ~31 mil tokens)**. Nenhuma ação interna se perdeu.
- Dez ferramentas de área (`studio`, `project`, `media`, `timeline`, `captions`, `audio`, `graphics`, `render`, `qa`, `plan`) substituem as granulares. As 35 ferramentas de ação que já eram coesas ficam com descrição curta.
- O manual completo de cada ferramenta e ação sai sob demanda: `studio action=guide topic=<tema | ferramenta | ferramenta.ação>`.
- As instruções do servidor caíram de 4460 para cerca de 2700 caracteres. O guia virou 13 temas curados, sem os parágrafos fora de lugar e os rótulos internos.
- Implementação em `src/mcp/surface.js`: uma fachada que traduz cada ação para a ferramenta interna (escopos, receitas, guarda da produção e registro de atividade continuam intactos), reescreve nomes internos em respostas, erros, prompts e no guia, e aceita os nomes antigos de clientes já configurados.
- Saíram da lista pública por serem redundantes: `media_analyze`, `media_detect_silences`, `media_detect_scenes` (cobertas pelo índice e pelos eventos), `timeline_set_transform`, `timeline_set_volume`, `audio_apply_fades` (cobertas por `timeline action=properties`), as cinco `motion_*` de template (cobertas por `motion_scene` e `creative_composition`) e `creative_workflow` (coberta por `creative_production`). Continuam chamáveis pelo nome interno.
- Verificação: `npm run mcp:verify`, que usa um cliente MCP real por stdio com dados isolados.

## Números (antes da consolidação)

| Medida | Valor |
|---|---|
| Ferramentas MCP | 161 |
| Ações (somando os `action` enums) | 501 |
| Definições das ferramentas (JSON) | ~240 KB, cerca de 69 mil tokens |
| `SERVER_INSTRUCTIONS` | 4460 de 4500 caracteres |
| Prompts / recursos | 5 prompts, 16 templates de recurso |
| Escopos | `read, edit, render, capture, publish`, todos liberados por padrão |
| Clientes com config pronta | Claude Desktop, Claude Code, Codex, stdio genérico, HTTP genérico |
| Testado fora do Claude | Uma vez: Codex, em `.qa/open-engine`, em 14/11 |

**O maior problema não é falta de capacidade, é o tamanho da superfície.** Hoje um agente recebe cerca de 69 mil tokens de definições antes de fazer qualquer coisa. O Claude Code contorna isso com o carregamento sob demanda de ferramentas (tool search), mas muitos clientes não fazem isso: degradam ou limitam com tantas ferramentas. Para ser um hub que funcione com qualquer modelo, isso precisa mudar primeiro.

## Mapa por área

| Área do hub | Ferramentas | Situação | Lacuna |
|---|---|---|---|
| **Projetos e organização** | `workspace_*` (2), `project_*` (16), `kanban_board`, `script_documents`, `recipes`, `storage_*` | Forte | Não há kit de marca próprio: `brand` é só um campo livre em `workspace_create` |
| **Mídia e entendimento** | `media_*` (~25), `media_semantics`, `speakers`, `creative_reference` | Forte | `media_analyze` e `media_analyze_project` se sobrepõem |
| **Edição de timeline** | `timeline_*` (~40), `captions_*` (3), `speech_edit`, `transcript_edit`, `montage`, `tracking_attach` | Forte | Sobreposições que dá para juntar: `timeline_set_transition` e `timeline_add_transition`; `timeline_trim_clip` e `timeline_trim_edge`; `speech_edit` e `transcript_edit` |
| **Áudio, voz e som** | `audio_*` (7), `audio_balance`, `audio_treatment`, `sound_design`, `sound_library_*` (2), `voice_models`, `voice_library`, `voice_narration` | Forte | Não gera música (só biblioteca local e importação) |
| **Visual e motion** | `motion_*` legado (5), `motion_scene`, `creative_composition`, `graphics_*` (2), `visual_pipeline`, `color_grade`, `stabilize`, `presenter_depth`, `presenter_fx`, `style_*` (3) | Forte, mas fragmentada | Três sistemas de motion convivem (legado, composição HTML e Motion Studio); `color_grade` repete partes de `visual_pipeline` |
| **Direção e autonomia** | `creative_plan_*` (5), `editorial_director`, `creative_direction`, `creative_world`, `direction_storyboard`, `edit_brief`, `retention`, `creative_workflow`, `creative_production`, `editorial_preferences`, `creative_preferences` | Muito grande | Quatro orquestradores com papéis parecidos (`editorial_director`, `creative_direction`, `creative_workflow`, `creative_production`); duas ferramentas de preferências |
| **Revisão e QA** | `qa_*` (3), `review_get_evidence`, `creative_review`, `production_get_status`, `render_frame` | Forte | Nada foi validado por humano; os gates medem, não julgam |
| **Entrega** | `render_*` (4), `publishing`, `publish_*` (2), `thumbnail_studio`, `vertical_cuts`, `creative_interchange`, `project_export_package` | Forte | `publish_prepare_package` e `publishing prepare` se sobrepõem |
| **Assets e geração** | `creative_assets`, `creative_catalog` | Fraca para um hub | Sem geração nem edição de imagem: a thumbnail só sai de quadros do vídeo; geração é repassada a um agente externo |

## O que falta para o MCP ser um hub de verdade

1. **Descoberta progressiva.** Um núcleo pequeno de cerca de 15 ferramentas sempre visível, e o resto carregado por área (`studio_get_capabilities` já é um ponto de partida). Em MCP, isso pode ser feito com conjuntos de ferramentas por área e `notifications/tools/list_changed`, ou com uma ferramenta de busca de ferramentas.
2. **Consolidação.** Juntar as sobreposições acima e reduzir os quatro orquestradores a um caminho claro. Meta realista: de 161 para menos de 70 ferramentas, sem perder nenhuma ação.
3. **Anotações de ferramenta.** Só `direction` tem `annotations`. Marcar `readOnlyHint` e `destructiveHint` em tudo permite que os clientes peçam confirmação só onde faz sentido.
4. **Escopos de verdade.** Hoje toda sessão recebe `publish` por padrão. Um hub aberto a qualquer agente deveria começar com `read, edit, render` e liberar `publish` e exclusão só por aprovação na UI.
5. **Versão do contrato.** O servidor se anuncia como `1.0.0` fixo. Uma versão por ferramenta, ou um changelog do contrato, é o que permite que terceiros dependam dele.
6. **Teste com vários modelos.** Rodar os mesmos briefs pelo Claude, pelo Codex e por pelo menos um modelo local. Isso diz se as instruções e os schemas são do Phanes ou do Claude.
7. **Prova humana do "edita sozinha".** Um conjunto pequeno de briefs variados (veja [breadth]), assistido e avaliado por você, para virar a métrica que a venda usa.
8. **Áreas novas, se fizerem sentido.** Kit de marca (logo, fontes, paleta e voz, usados por motion, legendas, thumbnail e narração), imagem (geração ou edição, local ou via provedor configurado) e música.

## Ordem sugerida

1. Consolidar e organizar as ferramentas por área (itens 1 e 2): sem isso, o resto não escala.
2. Anotações e escopos (itens 3 e 4): baratos e necessários antes de abrir para terceiros.
3. Benchmark com vários modelos e avaliação humana (itens 6 e 7): é o que transforma a promessa em argumento.
4. Kit de marca e imagem (item 8): ampliam o hub depois que a base estiver limpa.

[breadth]: CREATIVE_STUDIO_EDIT_GENRES.md
