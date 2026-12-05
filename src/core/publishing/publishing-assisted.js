'use strict';

/**
 * Redes em modo assistido: o programa prepara o texto e abre a página de envio; quem posta é o usuário.
 *
 * Por que não há envio direto (páginas oficiais lidas em 2026-11-17):
 *   - Instagram: a Graph API só publica em conta profissional, pede revisão do app e verificação de empresa para contas
 *     de terceiros, e o envio de arquivo local exige Facebook Login for Business com uma Página; não há agendamento.
 *   - TikTok: app não auditado só publica como privado, e as diretrizes dizem que utilitário de envio para a própria
 *     conta não passa na auditoria; não há agendamento.
 *
 * Um provedor assistido tem a mesma forma de um provedor com API (id, label, limites, validate, texts), sem a parte de rede.
 * Para ligar uma rede de verdade depois, basta trocar o objeto por um com `mode: 'api'` e as funções de publishing-youtube.js.
 */

const hashtag = tag => `#${String(tag).normalize('NFC').replace(/^#+/, '').replace(/[^\p{L}\p{N}_]+/gu, '')}`;
/** Legenda de vídeo curto: o texto e, numa linha própria, as tags como hashtags. */
function caption(pub) {
  const m = pub.metadata || {};
  const body = String(m.description || '').trim() || String(m.title || '').trim();
  const tags = (m.tags || []).map(hashtag).filter(t => t.length > 1);
  const missing = tags.filter(t => !body.toLowerCase().includes(t.toLowerCase()));
  return [body, missing.join(' ')].filter(Boolean).join('\n\n');
}

function shortVideo({ id, label, links, captionMax, hashtagMax, note }) {
  return {
    id, label, mode: 'assisted', nativeScheduling: false, links,
    limits: { captionChars: captionMax, ...(hashtagMax ? { hashtags: hashtagMax } : {}) },
    privacyOptions: ['public'],
    categories: [],
    note,
    texts: pub => [{ id: 'caption', label: 'Legenda', value: caption(pub) }],
    /** No modo assistido nada impede a preparação: são só avisos, a rede confere de verdade na hora de postar. */
    validate(pub) {
      const warnings = [], errors = [], m = pub.metadata || {}, src = pub.source || {};
      if (!String(m.title || '').trim() && !String(m.description || '').trim()) errors.push({ code: 'TITLE_REQUIRED', field: 'title', message: 'Escreva o texto da publicação.' });
      const text = caption(pub);
      if (text.length > captionMax) warnings.push({ code: 'CAPTION_TOO_LONG', field: 'description', message: `A legenda passa de ${captionMax} caracteres (tem ${text.length}).` });
      const count = (text.match(/#[\p{L}\p{N}_]+/gu) || []).length;
      if (hashtagMax && count > hashtagMax) warnings.push({ code: 'TOO_MANY_HASHTAGS', field: 'tags', message: `A legenda tem ${count} hashtags; o limite é ${hashtagMax}.` });
      if (Number(src.width) > Number(src.height)) warnings.push({ code: 'NOT_VERTICAL', field: 'source', message: `Vídeo horizontal: no ${label} ele aparece pequeno. O formato da rede é vertical (9:16).` });
      return { errors, warnings };
    }
  };
}

const providers = [
  shortVideo({
    id: 'instagram', label: 'Instagram', captionMax: 2200, hashtagMax: 30,
    links: [{ label: 'Instagram', url: 'https://www.instagram.com/' }, { label: 'Meta Business Suite', url: 'https://business.facebook.com/latest/home' }],
    note: 'A API do Instagram só publica em conta profissional e pede revisão do app pela Meta; por isso o envio é manual. Para agendar, use o Meta Business Suite.'
  }),
  shortVideo({
    id: 'tiktok', label: 'TikTok', captionMax: 2200,
    links: [{ label: 'TikTok Studio', url: 'https://www.tiktok.com/tiktokstudio/upload' }],
    note: 'A API do TikTok só publica como privado sem auditoria, e a auditoria não aceita ferramenta de envio para a própria conta; por isso o envio é manual. O TikTok Studio agenda pelo navegador.'
  })
];

module.exports = { providers, caption, hashtag };
