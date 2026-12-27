// Modo terminal/mock: testa router + Gartic + SQLite sem WhatsApp.
//   /user Nome  -> troca o jogador   /resposta -> mostra a resposta (debug)
//   /admin      -> liga/desliga o status de admin do jogador atual (Ana começa como admin)
//   /sair       -> encerra
import readline from 'node:readline';
import { createDatabase } from './db/database.js';
import { GameManager } from './core/gameManager.js';
import { createRouter } from './core/router.js';
import { games } from './games/index.js';

const GROUP = 'mock-group@g.us';
const db = createDatabase(':memory:');
const gameManager = new GameManager();
const router = createRouter({ games, gameManager, db, prefix: '!', cooldownMs: 0 });

let user = 'Ana';
const admins = new Set(['ana']);
let msgId = 0;

const out = (s) => console.log(s.split('\n').map((l) => `   ${l}`).join('\n'));
const transport = {
  async sendText(_jid, text, mentions = []) {
    out(`🤖 ${text}${mentions.length ? `\n   (menciona: ${mentions.join(', ')})` : ''}`);
    return true;
  },
  async sendTextAndGetKey() {
    return { id: `mock-${++msgId}`, fromMe: true };
  },
  async editText(_jid, _key, text) {
    out(`🤖 ${text}`);
    return true;
  },
  async sendImage(_jid, filePath, caption) {
    out(`🖼️  [imagem: ${filePath}]\n${caption}`);
  },
  async sendImageAndGetKey(_jid, filePath, caption) {
    out(`🖼️  [imagem: ${filePath}]\n${caption}`);
    return { id: `mock-${++msgId}`, fromMe: true };
  },
  async getProfilePictureUrl() {
    return null;
  },
  async react(_jid, key, emoji) {
    out(`↳ reação ${emoji} na mensagem #${key.id}`);
    return true;
  },
};

console.log('Pisholau (mock) — comece com !gartic · /user Nome · /resposta · /admin · /sair (Ana é admin)\n');
const rl = readline.createInterface({ input: process.stdin });

rl.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  if (text === '/sair') process.exit(0);
  if (text.startsWith('/user ')) {
    user = text.slice(6).trim() || user;
    return console.log(`(agora você é ${user})`);
  }
  if (text === '/admin') {
    const id = user.toLowerCase();
    admins.has(id) ? admins.delete(id) : admins.add(id);
    return console.log(`(${user} ${admins.has(id) ? 'agora é admin' : 'não é mais admin'})`);
  }
  if (text === '/resposta') {
    const s = gameManager.get(GROUP);
    return console.log(s?.data?.round?.entry ? `(resposta: ${s.data.round.entry.resposta})` : '(sem rodada ativa)');
  }
  console.log(`💬 ${user}: ${text}`);
  const who = user.toLowerCase(); // captura o autor desta mensagem
  router.handle({
    transport,
    groupJid: GROUP,
    senderJid: `${who}@s.whatsapp.net`,
    senderName: user,
    text,
    key: { id: ++msgId },
    isGroup: true,
    isAdmin: async () => admins.has(who),
  });
});
