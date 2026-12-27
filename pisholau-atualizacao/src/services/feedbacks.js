// !bug / !sugestao / !responder: textos e associação (ID no grupo de logs -> autor).
import { createJsonStore } from './jsonStore.js';

const MAX_FEEDBACKS = 2_000;
export const MAX_FEEDBACK_LENGTH = 3_000;
export const FEEDBACK_LABELS = Object.freeze({ bug: 'Bug', sugestao: 'Sugestão' });

export function createFeedbackStore(filePath) {
  const store = createJsonStore(filePath, {});
  return {
    get: (messageId) => (Object.hasOwn(store.data, messageId) ? store.data[messageId] : null),
    add(messageId, feedback) {
      store.data[messageId] = feedback;
      const ids = Object.keys(store.data);
      for (const id of ids.slice(0, Math.max(0, ids.length - MAX_FEEDBACKS))) delete store.data[id];
      return store.save();
    },
    markReplied(messageId) {
      if (!store.data[messageId]) return;
      store.data[messageId].repliedAt = Date.now();
      store.save();
    },
  };
}

export function formatFeedbackLog({ type, name, number, groupName, text, at }) {
  const when = new Date(at).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  return `${type === 'bug' ? '🐞' : '💡'} *Novo relato: ${FEEDBACK_LABELS[type]}*\n` +
    `━━━━━━━━━━━━━━\n` +
    `👤 *Quem:* ${name} (@${number})\n` +
    `👥 *Origem:* ${groupName}\n` +
    `🕒 *Quando:* ${when}\n` +
    `━━━━━━━━━━━━━━\n` +
    `📝 *Mensagem:*\n${text}`;
}

export function formatFeedbackAnswer({ type, text }, answer) {
  const excerpt = text.length > 200 ? `${text.slice(0, 200)}…` : text;
  return `📬 *Resposta do criador do Pisholau*\n\n` +
    `${type === 'bug' ? '🐞' : '💡'} *Sobre:* ${FEEDBACK_LABELS[type]}\n` +
    `📝 *Você enviou:*\n_${excerpt.replace(/\s+/g, ' ')}_\n\n` +
    `💬 *Resposta:*\n${answer}`;
}
