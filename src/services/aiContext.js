const MAX_MESSAGES_PER_CHAT = 10;
const MAX_CHATS = 5_000;
const chatMessages = new Map();
const privateIntroductionUsers = new Set();
const privateIntroductionClaims = new Set();

const isSupportedChat = (chatId) =>
  typeof chatId === 'string' &&
  (chatId.endsWith('@g.us') || chatId.endsWith('@s.whatsapp.net') || chatId.endsWith('@lid'));

export function rememberChatMessage(chatId, sender, text) {
  if (!isSupportedChat(chatId)) return;
  if (typeof text !== 'string') return;

  const cleanText = text.trim();
  const cleanSender = typeof sender === 'string' ? sender.trim() : '';
  if (!cleanText || !cleanSender || cleanText.startsWith('!')) return;

  const messages = chatMessages.get(chatId) ?? [];
  const previous = messages.at(-1);
  if (previous?.sender === cleanSender && previous.text === cleanText) return;

  messages.push({ sender: cleanSender, text: cleanText });
  if (messages.length > MAX_MESSAGES_PER_CHAT) {
    messages.splice(0, messages.length - MAX_MESSAGES_PER_CHAT);
  }

  chatMessages.delete(chatId);
  chatMessages.set(chatId, messages);
  if (chatMessages.size > MAX_CHATS) {
    chatMessages.delete(chatMessages.keys().next().value);
  }
}

export function getRecentChatMessages(chatId) {
  const messages = chatMessages.get(chatId);
  if (!messages) return [];

  chatMessages.delete(chatId);
  chatMessages.set(chatId, messages);
  return messages.map(({ sender, text }) => ({ sender, text }));
}

export function claimPrivateIntroduction(userId) {
  if (
    typeof userId !== 'string' ||
    (!userId.endsWith('@s.whatsapp.net') && !userId.endsWith('@lid')) ||
    privateIntroductionUsers.has(userId) ||
    privateIntroductionClaims.has(userId)
  ) return false;

  privateIntroductionClaims.add(userId);
  return true;
}

export function completePrivateIntroduction(userId) {
  if (!privateIntroductionClaims.delete(userId)) return false;

  privateIntroductionUsers.delete(userId);
  privateIntroductionUsers.add(userId);
  if (privateIntroductionUsers.size > MAX_CHATS) {
    privateIntroductionUsers.delete(privateIntroductionUsers.values().next().value);
  }
  return true;
}

export function releasePrivateIntroduction(userId) {
  return privateIntroductionClaims.delete(userId);
}
