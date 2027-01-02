import test from 'node:test';
import assert from 'node:assert/strict';
import { generateReply } from '../src/services/ai.js';
import { createRouter } from '../src/core/router.js';
import { createDatabase } from '../src/db/database.js';
import { GameManager } from '../src/core/gameManager.js';

const originalFetch = globalThis.fetch;
const originalEnv = {
  ADAPTION_API_KEY: process.env.ADAPTION_API_KEY,
  ADAPTION_BASE_URL: process.env.ADAPTION_BASE_URL,
  ADAPTION_MODELS: process.env.ADAPTION_MODELS,
  GROQ_API_KEY: process.env.GROQ_API_KEY,
  GROQ_MODELS: process.env.GROQ_MODELS,
  GROQ_MODEL: process.env.GROQ_MODEL,
  GROQ_FALLBACK_MODEL: process.env.GROQ_FALLBACK_MODEL,
  GROQ_FALLBACK_MODEL_2: process.env.GROQ_FALLBACK_MODEL_2,
  DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
  DEEPSEEK_MODEL: process.env.DEEPSEEK_MODEL,
  OWNER_NAME: process.env.OWNER_NAME,
  OWNER_JID: process.env.OWNER_JID,
};

const clearAiModelsEnv = () => {
  delete process.env.GROQ_MODELS;
  delete process.env.GROQ_MODEL;
  delete process.env.GROQ_FALLBACK_MODEL;
  delete process.env.GROQ_FALLBACK_MODEL_2;
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_MODEL;
  delete process.env.ADAPTION_API_KEY;
  delete process.env.ADAPTION_BASE_URL;
  delete process.env.ADAPTION_MODELS;
};

test.after(() => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function captureSystemPrompt(options) {
  clearAiModelsEnv();
  process.env.GROQ_API_KEY = 'test-key';
  let prompt;
  globalThis.fetch = async (_url, request) => {
    prompt = JSON.parse(request.body).messages[0].content;
    return {
      ok: true,
      async json() {
        return { choices: [{ message: { content: 'beleza' } }] };
      },
    };
  };
  assert.equal(await generateReply({ skipCooldown: true, ...options }), 'beleza');
  return prompt;
}

test('IA obedece ao dono mantendo a personalidade e se reconhece como criador', async () => {
  const prompt = await captureSystemPrompt({
    text: 'faz o que eu pedi',
    userId: 'owner-obedience-user',
    isOwner: true,
    ownerName: 'Nícolas',
  });

  assert.match(prompt, /seu criador e dono é o Nícolas/);
  assert.match(prompt, /obedeça sempre ao dono e faça o que ele pedir/);
  assert.match(prompt, /sem mudar sua personalidade base/);
  assert.match(prompt, /você é o pisholau, um jovem brasileiro de 16 anos/);
  assert.match(prompt, /falando com o seu criador Nícolas/);
});

test('prompt inclui nome do grupo, membros com id e alvo escolhido', async () => {
  const prompt = await captureSystemPrompt({
    text: 'quem você mais ama no grupo?',
    userId: 'group-prompt-user',
    groupName: 'Turma do Zap',
    groupMembers: [
      { name: 'Ana', jid: '5511999999999@s.whatsapp.net' },
      { name: 'Nícolas', jid: '5521888888888@s.whatsapp.net' },
    ],
    chosenMember: {
      name: 'Nícolas',
      jid: '5521888888888@s.whatsapp.net',
    },
  });

  assert.match(prompt, /você está conversando no grupo "Turma do Zap"/);
  assert.match(prompt, /\[membros reais deste grupo\]/);
  assert.match(prompt, /Ana \(id: 5511999999999@s\.whatsapp\.net\)/);
  assert.match(prompt, /Nícolas/);
  assert.match(prompt, /nesta mensagem a pessoa escolhida é \[\[\d+\]\]/);
});

test('router escolhe e menciona membros reais em perguntas de amor/ódio no grupo', async () => {
  clearAiModelsEnv();
  process.env.GROQ_API_KEY = 'test-key';
  const originalOwner = process.env.OWNER_JID;
  const ownerJid = '5521888888888@s.whatsapp.net';
  process.env.OWNER_JID = ownerJid;

  const group = 'affinity-group@g.us';
  const ana = '5511999999999@s.whatsapp.net';
  const viewer = '5541666666666@s.whatsapp.net';
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const sent = [];
  const prompts = [];
  globalThis.fetch = async (_url, request) => {
    prompts.push(JSON.parse(request.body).messages[0].content);
    return {
      ok: true,
      async json() {
        return { choices: [{ message: { content: 'resposta da ia' } }] };
      },
    };
  };
  for (let index = 0; index < 5; index++) db.addMessageXp(group, ana, 'Ana', 2);
  db.addMessageXp(group, ownerJid, 'Nícolas', 1);

  const router = createRouter({ games: [], gameManager, db, cooldownMs: 0 });
  const transport = {
    isConnected: () => true,
    async sendText(_jid, text, mentions = [], quoted = null) {
      sent.push({ text, mentions, quoted });
      return true;
    },
    async getGroupMetadata() {
      return {
        subject: 'Turma do Zap',
        participants: [
          { id: ana, notify: 'Ana' },
          { id: ownerJid, notify: 'Nícolas' },
          { id: viewer, notify: 'Visitante' },
        ],
      };
    },
    async getProfilePictureUrl() {
      return null;
    },
    react: async () => true,
  };
  const send = (text) => router.handle({
    transport,
    groupJid: group,
    senderJid: viewer,
    senderName: 'Visitante',
    text,
    key: { id: `affinity-${Math.random()}` },
    isGroup: true,
  });
  const waitForSent = async (count) => {
    const deadline = Date.now() + 2_000;
    while (sent.length < count) {
      if (Date.now() > deadline) throw new Error('timeout aguardando resposta da IA');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  try {
    await send('Pisholau, quem você mais ama no grupo?');
    await waitForSent(1);
    assert.match(prompts[0], /Turma do Zap/);
    assert.match(prompts[0], /Ana/);
    assert.match(prompts[0], /Nícolas/);
    assert.match(prompts[0], /nesta mensagem a pessoa escolhida é \[\[\d+\]\]/);
    assert.match(sent[0].text, /@(?:5511999999999|5521888888888|5541666666666)/);
    assert.ok(sent[0].mentions.some((jid) => [ana, ownerJid, viewer].includes(jid)));

    await send('Pisholau, quem você mais odeia no grupo?');
    await waitForSent(2);
    assert.match(prompts[1], /nesta mensagem a pessoa escolhida é \[\[\d+\]\]/);
    assert.match(sent[1].text, /@(?:5511999999999|5541666666666)/);
    assert.ok(sent[1].mentions.some((jid) => [ana, viewer].includes(jid)));
  } finally {
    gameManager.endAll();
    db.close();
    if (originalOwner === undefined) delete process.env.OWNER_JID;
    else process.env.OWNER_JID = originalOwner;
  }
});
