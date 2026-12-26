import { createJsonStore } from './jsonStore.js';

const MAX_MESSAGES_PER_CHAT = 10;
const MAX_CHATS = 5_000;
const chatMessages = new Map();
const pendingGreetings = new Set();
// Quem já viu a sugestão do !ajuda (uma única vez por grupo/PV, persistido).
let greeted = new Set();
let greetingStore = null;

export function configureGreetingStore(filePath) {
  greetingStore = createJsonStore(filePath, []);
  greeted = new Set(greetingStore.data);
  pendingGreetings.clear();
}

const isSupportedChat = (chatId) =>
  typeof chatId === 'string' &&
  (chatId.endsWith('@g.us') || chatId.endsWith('@s.whatsapp.net') || chatId.endsWith('@lid'));

const isValidBotUserId = (userId) =>
  typeof userId === 'string' &&
  (userId.endsWith('@s.whatsapp.net') || userId.endsWith('@lid'));

/** true somente na primeira interação daquele grupo/PV. */
export function claimGreeting(key) {
  if (typeof key !== 'string' || !key) return false;
  if (greeted.has(key) || pendingGreetings.has(key)) return false;
  pendingGreetings.add(key);
  return true;
}

export function completeGreeting(key) {
  if (!pendingGreetings.delete(key)) return false;
  greeted.add(key);
  if (greeted.size > MAX_CHATS) greeted.delete(greeted.values().next().value);
  greetingStore?.set([...greeted]);
  greetingStore?.save();
  return true;
}

export function releaseGreeting(key) {
  return pendingGreetings.delete(key);
}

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
  if (!isValidBotUserId(userId)) return false;
  return claimGreeting(`private:${userId}`);
}

export function completePrivateIntroduction(userId) {
  if (!isValidBotUserId(userId)) return false;
  return completeGreeting(`private:${userId}`);
}

export function releasePrivateIntroduction(userId) {
  if (!isValidBotUserId(userId)) return false;
  return releaseGreeting(`private:${userId}`);
}
