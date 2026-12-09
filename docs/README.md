# Documentação do Phanes

| Pasta | O que tem |
|---|---|
| [guias/](guias/) | Como usar, instalar, empacotar e conectar agentes. Vale para o produto de hoje. |
| [sistemas/](sistemas/) | Como cada parte funciona: contratos, decisões e medições de referência citadas pelo código. |
| [historico/](historico/) | Relatórios de entrega, correções, auditorias e planos, com data. Registram o que valia naquele dia. |
| [images/](images/) | Imagens usadas pelos documentos. |

Os dois `.json` desta pasta são inventários de licença e origem: `CREATIVE_REUSE_INVENTORY.json` (gerado por `scripts/vendor/audit-creative-sources.js`) e `PROFESSIONAL_SKILL_DEPENDENCIES.json`.

## guias

- [INSTRUCOES.md](guias/INSTRUCOES.md): iniciar o Phanes, usar o editor e conectar clientes MCP
- [EDITOR_DE_VIDEO.md](guias/EDITOR_DE_VIDEO.md): o editor de vídeo
- [AGENT_VIDEO_PRODUCTION.md](guias/AGENT_VIDEO_PRODUCTION.md): produção de vídeo por agente MCP
- [DESKTOP_INSTALL_AND_BUILD.md](guias/DESKTOP_INSTALL_AND_BUILD.md): build do desktop e instalador Windows
- [QWEN3_TTS_INTEGRATION.md](guias/QWEN3_TTS_INTEGRATION.md): Qwen3-TTS e Voice Studio
- [CHATTERBOX_PT_BR.md](guias/CHATTERBOX_PT_BR.md): segundo motor de voz, pt-BR
- [GSAP_LICENCA.md](guias/GSAP_LICENCA.md): situação da licença do GSAP
- [RASCUNHO_EULA.md](guias/RASCUNHO_EULA.md): rascunho do contrato de licença de uso, para revisão de advogado
- [RASCUNHO_PRIVACIDADE.md](guias/RASCUNHO_PRIVACIDADE.md): rascunho da política de privacidade (LGPD, dados do Google), para revisão de advogado

## sistemas

- [ARQUITETURA_E_PROXIMOS_PASSOS.md](sistemas/ARQUITETURA_E_PROXIMOS_PASSOS.md): visão geral das camadas (última revisão em 18/11)
- [OPEN_CREATIVE_ENGINE.md](sistemas/OPEN_CREATIVE_ENGINE.md): motor de composição aberto
- [PHANES_CREATIVE_HUB_MAP.md](sistemas/PHANES_CREATIVE_HUB_MAP.md): mapa das ferramentas MCP por área
- [EDITORIAL_DIRECTOR.md](sistemas/EDITORIAL_DIRECTOR.md): cenas narrativas e revisão criativa
- [CREATIVE_DIRECTION.md](sistemas/CREATIVE_DIRECTION.md): direção criativa autoral
- [MOTION_DIRECTION.md](sistemas/MOTION_DIRECTION.md): direção de movimento guiada por referência
- [CREATIVE_STUDIO_PROFESSIONAL_VISUAL_PIPELINE.md](sistemas/CREATIVE_STUDIO_PROFESSIONAL_VISUAL_PIPELINE.md): pipeline visual e câmera de direção
- [PRESENTER_DEPTH_AND_SOUND_DESIGN.md](sistemas/PRESENTER_DEPTH_AND_SOUND_DESIGN.md): profundidade com apresentador e sound design
- [AUDIO_MIX_AND_READABILITY.md](sistemas/AUDIO_MIX_AND_READABILITY.md): mixagem "voz primeiro" e tempo de leitura
- [VOICE_QUALITY_AND_AUDIO_MANAGEMENT.md](sistemas/VOICE_QUALITY_AND_AUDIO_MANAGEMENT.md): vozes PT-BR e gerenciamento de áudio
- [CREATIVE_STUDIO_UNIFIED_LIBRARY.md](sistemas/CREATIVE_STUDIO_UNIFIED_LIBRARY.md): biblioteca unificada de recursos
- [CREATIVE_STUDIO_EDIT_GENRES.md](sistemas/CREATIVE_STUDIO_EDIT_GENRES.md): gêneros e níveis de edição
- [CREATIVE_STUDIO_RETENTION.md](sistemas/CREATIVE_STUDIO_RETENTION.md): réguas de retenção medidas nas referências
- [CREATIVE_STUDIO_TIER_S.md](sistemas/CREATIVE_STUDIO_TIER_S.md): números de referência "Tier S"
- [CREATIVE_STUDIO_BENCHMARK_EDITING.md](sistemas/CREATIVE_STUDIO_BENCHMARK_EDITING.md): análise do vídeo de referência

## historico

| Documento | Assunto |
|---|---|
| [EDITOR_BLACK_SCREEN_FIX.md](historico/EDITOR_BLACK_SCREEN_FIX.md) | Correção da tela preta do editor (13/11) |
| [OPEN_CREATIVE_ENGINE_DELIVERY.md](historico/OPEN_CREATIVE_ENGINE_DELIVERY.md) | Entrega do Open Creative Engine (14/11) |
| [CREATIVE_STUDIO_CAPABILITY_AUDIT.md](historico/CREATIVE_STUDIO_CAPABILITY_AUDIT.md) | Auditoria de capacidades (14/11) |
| [PROFESSIONAL_EDITING_FUNDAMENTALS.md](historico/PROFESSIONAL_EDITING_FUNDAMENTALS.md) | Fundamentos de edição e compatibilidade de mídia (14/11) |
| [CREATIVE_STUDIO_PROFESSIONAL_CAPABILITIES.md](historico/CREATIVE_STUDIO_PROFESSIONAL_CAPABILITIES.md) | Capacidades profissionais de edição (15/11) |
| [PROFESSIONAL_SKILL_INTEGRATION_MATRIX.md](historico/PROFESSIONAL_SKILL_INTEGRATION_MATRIX.md) | Matriz de decisões da integração de skills (15/11) |
| [PROFESSIONAL_SKILL_INTEGRATION.md](historico/PROFESSIONAL_SKILL_INTEGRATION.md) | Integração de skills e composição (15/11) |
| [QWEN_BASE_CLONE_FIX.md](historico/QWEN_BASE_CLONE_FIX.md) | Correção da clonagem Qwen Base (15/11) |
| [CREATIVE_STUDIO_AUTONOMOUS_CREATIVE_DIRECTOR.md](historico/CREATIVE_STUDIO_AUTONOMOUS_CREATIVE_DIRECTOR.md) | Direção criativa autônoma (16/11) |
| [CREATIVE_STUDIO_CINEMATIC_PRODUCTION.md](historico/CREATIVE_STUDIO_CINEMATIC_PRODUCTION.md) | Produção cinematográfica autônoma (16/11) |
| [CREATIVE_STUDIO_PRODUCT_PARITY.md](historico/CREATIVE_STUDIO_PRODUCT_PARITY.md) | Paridade de produto com editores comerciais (16/11) |
| [CREATIVE_STUDIO_REFERENCE_INTEGRATION.md](historico/CREATIVE_STUDIO_REFERENCE_INTEGRATION.md) | Integração das referências visuais (16/11) |
| [CREATIVE_STUDIO_VISUAL_INTELLIGENCE.md](historico/CREATIVE_STUDIO_VISUAL_INTELLIGENCE.md) | Inteligência visual e edição multiestilo (16/11) |
| [CREATIVE_STUDIO_FINISHING.md](historico/CREATIVE_STUDIO_FINISHING.md) | Acabamento: áudio, texto, miniaturas, exportação (18/11) |
| [CREATIVE_STUDIO_MODERNIZATION.md](historico/CREATIVE_STUDIO_MODERNIZATION.md) | Modernização do desktop e migração para React |
| [PHANES_WAVE1.md](historico/PHANES_WAVE1.md) | Onda 1 do relatório de concorrentes |
| [CREATIVE_STUDIO_AUTONOMOUS_PRODUCTION.md](historico/CREATIVE_STUDIO_AUTONOMOUS_PRODUCTION.md) | Bloco D: produção autônoma (20/11) |
| [PHANES_CREATIVE_EXCELLENCE.md](historico/PHANES_CREATIVE_EXCELLENCE.md) | Excelência criativa (21/11) |
| [PHANES_MOTION_STUDIO_PRO.md](historico/PHANES_MOTION_STUDIO_PRO.md) | Motion Studio Pro (21/11) |
| [PHANES_AUDITORIA_PRODUTO_E_MERCADO_2026-12-01.md](historico/PHANES_AUDITORIA_PRODUTO_E_MERCADO_2026-12-01.md) | Auditoria de produto e mercado (01/12) |
| [PHANES_PLANO_TIER_S.md](historico/PHANES_PLANO_TIER_S.md) | Plano para chegar a Tier S (01/12) |
| [PHANES_PRONTIDAO_VENDA_2026-12-07.md](historico/PHANES_PRONTIDAO_VENDA_2026-12-07.md) | Prontidão para venda: mercado, distribuição, correções (07/12) |
| [PHANES_AUDITORIA_PRONTIDAO_FUNCIONAL_2026-12-07.md](historico/PHANES_AUDITORIA_PRONTIDAO_FUNCIONAL_2026-12-07.md) | Prontidão por feature, bloqueios externos e critérios de aceite (07/12) |
| [CREATIVE_STUDIO_ADVANCED_CREATION.md](historico/CREATIVE_STUDIO_ADVANCED_CREATION.md) | Bloco C: criação avançada |
