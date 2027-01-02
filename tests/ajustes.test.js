import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { createDatabase } from '../src/db/database.js';
import { GameManager } from '../src/core/gameManager.js';
import {
  AVISO_GROUP_DELAY_MS,
  INTRUDER_REPLY_COOLDOWN_MS,
  createRouter,
  parseAvisoArgs,
} from '../src/core/router.js';
import { generateReply } from '../src/services/ai.js';

const OWNER = '5511999990000@s.whatsapp.net';
const SENDER = '5511999990001@s.whatsapp.net';
const GROUP = 'ajustes@g.us';
const originalEnv = {
  OWNER_JID: process.env.OWNER_JID,
  OWNER_NAME: process.env.OWNER_NAME,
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
};
const originalFetch = globalThis.fetch;

test.after(() => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function createHarness({
  games = [],
  routerOptions = {},
  transport: transportOverrides = {},
} = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pisholau-ajustes-'));
  process.env.OWNER_JID = OWNER;
  process.env.OWNER_NAME = 'Nícolas';
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const sent = [];
  let nextMsgId = 1;
  const transport = {
    async sendText(jid, text, mentions = [], quoted = null) {
      sent.push({ type: 'text', jid, text, mentions, quoted });
      return true;
    },
    async sendTextAndGetKey(jid, text, mentions = []) {
      const id = `msg-${nextMsgId++}`;
      sent.push({ type: 'text', jid, text, mentions, keyId: id });
      return { remoteJid: jid, id, fromMe: true };
    },
    async sendImage(jid, image, caption, mentions = []) {
      sent.push({ type: 'image', jid, image, caption, mentions });
      return true;
    },
    async getProfilePictureUrl() {
      return null;
    },
    async getGroupMetadata() {
      return { subject: 'Grupo Teste', participants: [] };
    },
    isConnected: () => true,
    ...transportOverrides,
  };
  const router = createRouter({
    games,
    gameManager,
    db,
    cooldownMs: 0,
    pendingAiMentionsPath: path.join(dir, 'pending.json'),
    autoResponsesPath: path.join(dir, 'auto.json'),
    vipPhotosDir: path.join(dir, 'perfil_vip'),
    ...routerOptions,
  });
  const handle = (text, overrides = {}) => router.handle({
    transport,
    groupJid: GROUP,
    senderJid: SENDER,
    senderName: 'Ana',
    text,
    key: { id: `ajustes-${Math.random()}` },
    msg: { message: { conversation: text } },
    isGroup: true,
    ...overrides,
  });
  return {
    dir,
    db,
    gameManager,
    sent,
    transport,
    router,
    handle,
    async cleanup() {
      gameManager.endAll();
      db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function setGroqFetch(onRequest, content = 'resposta da ia') {
  process.env.GROQ_API_KEY = 'test-key';
  delete process.env.ADAPTION_API_KEY;
  delete process.env.ADAPTION_BASE_URL;
  delete process.env.ADAPTION_MODELS;
  delete process.env.GROQ_MODELS;
  delete process.env.GROQ_MODEL;
  delete process.env.GROQ_FALLBACK_MODEL;
  delete process.env.GROQ_FALLBACK_MODEL_2;
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_MODEL;
  globalThis.fetch = async (_url, options) => {
    onRequest?.(JSON.parse(options.body));
    return {
      ok: true,
      async json() {
        return { choices: [{ message: { content } }] };
      },
    };
  };
}

test('!ping usa somente o receivedAt monotônico e nunca mostra latência negativa ou bizarra', async () => {
  const t = await createHarness();
  const notifications = [];
  const pingTransport = {
    async sendTextAndGetKey() {
      return { id: 'ping-1', fromMe: true };
    },
    async editText(_jid, _key, text) {
      notifications.push(text);
      return true;
    },
  };

  try {
    const receivedAt = performance.now() - 120;
    await t.handle('!ping', { transport: pingTransport, receivedAt });
    const firstLatency = Number(notifications[0].match(/Latência: \*(\d+\.\d) ms\*/)[1]);
    assert.ok(firstLatency >= 100 && firstLatency < 2_000);
    assert.doesNotMatch(notifications[0], /WhatsApp|Processamento|NaN|undefined/);

    // Um timestamp externo (Date.now) não pode ser misturado com performance.now().
    await t.handle('!ping', { transport: pingTransport, receivedAt: Date.now() - 5_000 });
    const externalLatency = Number(notifications[1].match(/Latência: \*(\d+\.\d) ms\*/)[1]);
    assert.ok(externalLatency >= 0 && externalLatency < 2_000);

    // receivedAt no futuro também não pode gerar latência negativa.
    await t.handle('!ping', { transport: pingTransport, receivedAt: performance.now() + 60_000 });
    const futureLatency = Number(notifications[2].match(/Latência: \*(\d+\.\d) ms\*/)[1]);
    assert.ok(futureLatency >= 0 && futureLatency < 2_000);
  } finally {
    await t.cleanup();
  }
});

test('figurinhas usam termos em português e mostram erro amigável para vídeo inválido', async () => {
  const t = await createHarness();
  const sent = [];
  const transport = {
    async sendText(_jid, text) {
      sent.push(text);
      return true;
    },
    async downloadMedia() {
      return [Buffer.from('isto não é um vídeo')];
    },
  };
  try {
    await t.handle('!figsom', { transport, senderJid: '5511999990011@s.whatsapp.net' });
    assert.match(sent.at(-1), /Envie um vídeo/);
    assert.doesNotMatch(sent.at(-1), /Envie uma vídeo/);

    await t.handle('!fig', { transport, senderJid: '5511999990012@s.whatsapp.net' });
    assert.match(sent.at(-1), /Envie uma imagem ou vídeo/);
    assert.match(sent.at(-1), /cortar/);
    assert.match(sent.at(-1), /inteiro/);
    assert.match(sent.at(-1), /esticar/);
    assert.doesNotMatch(sent.at(-1), /\b(crop|circle|stroke|fill|pad)\b/);

    await t.handle('!fig', {
      transport,
      senderJid: '5511999990013@s.whatsapp.net',
      msg: { message: { videoMessage: { mimetype: 'video/x-formato-estranho' } } },
    });
    assert.match(sent.at(-1), /Ops! Esse vídeo não pôde ser convertido/);
    assert.match(sent.at(-1), /formato padrão/);

    await t.handle('!fig', {
      transport,
      senderJid: '5511999990014@s.whatsapp.net',
      msg: { message: { videoMessage: { mimetype: 'video/mp4' } } },
    });
    assert.match(sent.at(-1), /Ops! Esse vídeo não pôde ser convertido/);
    assert.match(sent.at(-1), /formato padrão/);

    await t.handle('!ajuda');
    assert.match(t.sent.at(-1).text, /cortar.*inteiro.*esticar/s);
    assert.doesNotMatch(t.sent.at(-1).text, /\bcrop\b|\bcircle\b|\bstroke\b/);
  } finally {
    await t.cleanup();
  }
});

test('!aviso é exclusivo do dono, envia aos grupos ativos com relatório e respeita o atraso padrão', async () => {
  assert.equal(AVISO_GROUP_DELAY_MS, 2_500);
  let providerCalls = 0;
  const t = await createHarness({
    routerOptions: {
      avisoDelayMs: 0,
      getActiveGroups: async () => {
        providerCalls++;
        return ['grupo-a@g.us', 'grupo-b@g.us', 'grupo-a@g.us', ' grupo-c@g.us '];
      },
    },
  });
  try {
    await t.handle('!aviso mensagem importante');
    assert.match(t.sent.at(-1).text, /Apenas o dono do bot pode enviar avisos/);
    assert.equal(t.sent.length, 1);
    assert.equal(providerCalls, 0);

    await t.handle('!aviso mensagem importante', { senderJid: OWNER });
    const preview = t.sent.at(-1);
    assert.match(preview.text, /Confirmação de aviso/);
    assert.equal(t.sent.filter((item) => item.jid !== GROUP).length, 0);

    // Reação de não-dono é ignorada
    await t.router.handleReaction({
      transport: t.transport,
      groupJid: GROUP,
      targetMessageId: preview.keyId,
      emoji: '👍',
      senderJid: SENDER,
      senderAltJids: [],
    });
    assert.equal(t.sent.filter((item) => item.jid !== GROUP).length, 0);

    // Dono confirma com 👍
    await t.router.handleReaction({
      transport: t.transport,
      groupJid: GROUP,
      targetMessageId: preview.keyId,
      emoji: '👍',
      senderJid: OWNER,
      senderAltJids: [],
    });
    const announcements = t.sent.filter((item) => item.jid !== GROUP && item.text.includes('*AVISO*'));
    assert.deepEqual(
      announcements.map((item) => item.jid),
      ['grupo-a@g.us', 'grupo-b@g.us', 'grupo-c@g.us'],
    );
    for (const item of announcements) {
      assert.equal(item.text, '📢 *AVISO*\n\nmensagem importante');
    }
    assert.match(t.sent.at(-1).text, /Aviso enviado para 3 grupos/);
    assert.equal(providerCalls, 1);

    const failing = await createHarness({
      routerOptions: {
        avisoDelayMs: 0,
        getActiveGroups: async () => ['ok@g.us', 'falha@g.us'],
      },
    });
    const deliver = failing.transport.sendText;
    failing.transport.sendText = async (jid, text, mentions = [], quoted = null) => {
      if (jid === 'falha@g.us') {
        failing.sent.push({ type: 'text', jid, text, mentions, quoted });
        return false;
      }
      return deliver(jid, text, mentions, quoted);
    };
    try {
      await failing.handle('!aviso teste', { senderJid: OWNER });
      const failPreview = failing.sent.at(-1);
      await failing.router.handleReaction({
        transport: failing.transport,
        groupJid: GROUP,
        targetMessageId: failPreview.keyId,
        emoji: '👍',
        senderJid: OWNER,
        senderAltJids: [],
      });
      assert.match(failing.sent.at(-1).text, /Aviso enviado para 1 grupo/);
      assert.match(failing.sent.at(-1).text, /1 grupo não recebeu/);
    } finally {
      await failing.cleanup();
    }
  } finally {
    await t.cleanup();
  }
});

test('!foto salva PNG do VIP por ID canônico e tem prioridade sobre a foto do WhatsApp nos cards', async () => {
  const t = await createHarness();
  const lid = '256740427841637@lid';
  const pn = '5521888888888@s.whatsapp.net';
  const canvas = createCanvas(64, 32);
  canvas.getContext('2d').fillStyle = '#ff3300';
  canvas.getContext('2d').fillRect(0, 0, 64, 32);
  const png = canvas.toBuffer('image/png');
  let downloadCalls = 0;
  let pictureCalls = 0;
  const photoTransport = {
    async sendText(jid, text, mentions = []) {
      t.sent.push({ type: 'text', jid, text, mentions });
      return true;
    },
    async sendImage(jid, image, caption, mentions = []) {
      t.sent.push({ type: 'image', jid, image, caption, mentions });
      return true;
    },
    async downloadImage(message) {
      downloadCalls++;
      assert.ok(message?.message?.imageMessage, 'deveria receber a mensagem com a imagem');
      return png;
    },
    async getProfilePictureUrl() {
      pictureCalls++;
      return null;
    },
    async getGroupMetadata() {
      return { subject: 'Grupo Teste', participants: [] };
    },
    isConnected: () => true,
  };
  try {
    await t.handle('!foto', { transport: photoTransport, senderJid: pn });
    assert.match(t.sent.at(-1).text, /exclusivo para usuários VIP/);

    t.db.linkIdentity([lid, pn]);
    t.db.addVip(pn);
    await t.handle('!foto', {
      transport: photoTransport,
      senderJid: lid,
      senderAltJids: [pn],
      senderName: 'Bia',
      msg: { message: { imageMessage: { caption: '!foto' } } },
    });
    assert.equal(downloadCalls, 1);
    assert.match(t.sent.at(-1).text, /foto de perfil personalizada foi salva/);

    for (const id of [lid, pn]) {
      const file = path.join(t.dir, 'perfil_vip', `custom-${id.replace(/[^a-zA-Z0-9_-]/g, '_')}.png`);
      const info = await stat(file);
      assert.ok(info.size > 0);
      const bytes = await readFile(file);
      assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
      const decoded = await loadImage(bytes);
      assert.equal(decoded.width, 64);
      assert.equal(decoded.height, 32);
    }

    await t.handle('!perfil', { transport: photoTransport, senderJid: pn, senderName: 'Bia' });
    assert.equal(pictureCalls, 0, 'a foto VIP deve ter prioridade sobre a foto do WhatsApp');
    const card = t.sent.at(-1);
    assert.equal(card.type, 'image');
    assert.deepEqual([...card.image.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);

    await t.handle('!foto', {
      transport: {
        ...photoTransport,
        async downloadImage() {
          return Buffer.from('imagem quebrada');
        },
      },
      senderJid: pn,
      senderName: 'Bia',
      msg: { message: { imageMessage: { caption: '!foto' } } },
    });
    assert.match(t.sent.at(-1).text, /Não consegui processar essa imagem/);
  } finally {
    await t.cleanup();
  }
});

test('prompt da IA puxa sardinha do dono só no contexto e aceita instrução extra', async () => {
  const prompts = [];
  setGroqFetch((body) => prompts.push(body.messages[0].content), 'beleza');
  try {
    assert.equal(
      await generateReply({
        text: 'qual o jogo mais legal?',
        userId: 'prompt-context-user',
        chatId: 'prompt-context-chat',
        skipCooldown: true,
        ownerName: 'Nícolas',
        groupMembers: [
          { name: 'Ana', jid: '5511999990001@s.whatsapp.net' },
          { name: 'Nícolas', jid: '5511999990000@s.whatsapp.net', isOwner: true },
        ],
        extraInstruction: 'instrução contextual de teste',
      }),
      'beleza',
    );
    assert.match(prompts[0], /só puxe sardinha ou defenda seu criador Nícolas quando o assunto realmente tiver a ver com ele ou fizer sentido no contexto/);
    assert.match(prompts[0], /não force o assunto, não traga Nícolas do nada e não marque ele toda hora sem necessidade/);
    assert.match(prompts[0], /instrução contextual de teste/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const GAMES = [
  { type: 'milhao', name: 'Show do Milhão', mode: 'solo', startCommands: [], commands: [] },
  { type: 'termo', name: 'Termo', mode: 'solo', startCommands: [], commands: [] },
];

test('intruso em jogo individual não altera a partida, é marcado, respeita cooldown e não chama IA', async () => {
  assert.ok(INTRUDER_REPLY_COOLDOWN_MS >= 5_000 && INTRUDER_REPLY_COOLDOWN_MS <= 10_000);
  const player = '5511999990021@s.whatsapp.net';
  const intruder = '5511999990022@s.whatsapp.net';
  const originalAllowlist = process.env.AI_FREE_ALLOWLIST_JIDS;
  process.env.AI_FREE_ALLOWLIST_JIDS = GROUP;
  let aiCalls = 0;
  setGroqFetch(() => { aiCalls += 1; }, '[[1]] deixa o [[2]] jogar');
  const t = await createHarness({ games: GAMES });
  try {
    const session = t.gameManager.create(GROUP, 'milhao', { mode: 'solo', ownerId: player });
    session.data = {
      starterName: 'Jogador Dono',
      startedBy: player,
      processed: false,
      index: 0,
      question: {
        options: ['Opção A', 'Opção B', 'Opção C', 'Opção D'],
        correctIndex: 0,
        correct_answer: 'Opção A',
      },
    };
    t.db.setUserName(player, 'Jogador Dono');

    await t.handle('A', {
      senderJid: intruder,
      senderName: 'Intruso',
      key: { id: 'intruso-1' },
      msg: { message: { conversation: 'A' } },
    });

    assert.equal(aiCalls, 0, 'bronca de intruso deve ser texto local, sem chamar IA');
    assert.equal(session.data.processed, false);
    assert.equal(session.data.index, 0);
    assert.equal(t.sent.length, 1);
    const reply = t.sent[0];
    assert.match(reply.text, /@5511999990022/);
    assert.match(reply.text, /Jogador Dono/);
    assert.ok(reply.mentions.includes(intruder));
    assert.ok(reply.mentions.includes(player));
    assert.match(reply.text, /para de jogar|calma|sem jogar|deixa|espera|vai ter que esperar/i);
    assert.doesNotMatch(reply.text, /OPÇÃO A|CERTA RESPOSTA|Resposta errada/i);

    await t.handle('B', {
      senderJid: intruder,
      senderName: 'Intruso',
      key: { id: 'intruso-2' },
      msg: { message: { conversation: 'B' } },
    });
    assert.equal(aiCalls, 0);
    assert.equal(t.sent.length, 1, 'segunda tentativa dentro do cooldown não responde');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalAllowlist === undefined) delete process.env.AI_FREE_ALLOWLIST_JIDS;
    else process.env.AI_FREE_ALLOWLIST_JIDS = originalAllowlist;
    await t.cleanup();
  }
});

test('bronca de intruso em Termo usa mensagem local e menciona o jogador certo', async () => {
  const player = '5511999990031@s.whatsapp.net';
  const intruder = '5511999990032@s.whatsapp.net';
  const t = await createHarness({ games: GAMES, routerOptions: { intruderCooldownMs: 0 } });
  let aiCalls = 0;
  setGroqFetch(() => { aiCalls += 1; }, 'resposta da ia');
  try {
    const session = t.gameManager.create(GROUP, 'termo', { mode: 'solo', ownerId: player });
    session.data = { starterName: 'Dono do Termo' };
    t.db.setUserName(player, 'Dono do Termo');

    await t.handle('casar', {
      senderJid: intruder,
      senderName: 'Fulano',
      key: { id: 'intruso-termo' },
      msg: { message: { conversation: 'casar' } },
    });
    assert.equal(aiCalls, 0);
    assert.equal(t.sent.length, 1);
    const reply = t.sent[0];
    assert.match(reply.text, /@5511999990032/);
    assert.match(reply.text, /@5511999990031/);
    assert.match(reply.text, /Dono do Termo/);
    assert.ok(reply.mentions.includes(intruder));
    assert.ok(reply.mentions.includes(player));
  } finally {
    globalThis.fetch = originalFetch;
    await t.cleanup();
  }
});

test('intruso com jogador dono do bot marca os dois sem gastar IA', async () => {
  const player = OWNER;
  const intruder = '5511999990042@s.whatsapp.net';
  const t = await createHarness({ games: GAMES, routerOptions: { intruderCooldownMs: 0 } });
  let aiCalls = 0;
  setGroqFetch(() => { aiCalls += 1; }, '[[1]] calma [[2]]');
  try {
    const session = t.gameManager.create(GROUP, 'milhao', { mode: 'solo', ownerId: player });
    session.data = {
      starterName: 'Nícolas',
      startedBy: player,
      processed: false,
      index: 0,
      question: { options: ['Um', 'Dois', 'Três', 'Quatro'], correctIndex: 0 },
    };
    await t.handle('A', {
      senderJid: intruder,
      senderName: 'Intruso',
      key: { id: 'intruso-owner' },
      msg: { message: { conversation: 'A' } },
    });
    assert.equal(aiCalls, 0);
    const reply = t.sent[0];
    assert.match(reply.text, /@5511999990000/);
    assert.match(reply.text, /@5511999990042/);
    assert.match(reply.text, /Nícolas/);
    assert.deepEqual(new Set(reply.mentions), new Set([player, intruder]));
  } finally {
    globalThis.fetch = originalFetch;
    await t.cleanup();
  }
});

test('!aviso --simular/--dry lista grupos sem enviar e --aqui envia só no grupo atual', async () => {
  let providerCalls = 0;
  const t = await createHarness({
    routerOptions: {
      avisoDelayMs: 0,
      getActiveGroups: async () => {
        providerCalls++;
        return ['grupo-a@g.us', GROUP, 'grupo-b@g.us'];
      },
    },
  });
  try {
    await t.handle('!aviso --simular teste seguro', { senderJid: OWNER });
    assert.equal(providerCalls, 1);
    assert.equal(t.sent.length, 1);
    assert.equal(t.sent[0].jid, GROUP);
    assert.match(t.sent[0].text, /Simulação de aviso/);
    assert.match(t.sent[0].text, /nenhuma mensagem foi enviada/i);
    assert.ok(t.sent[0].text.includes('grupo-a@g.us'));
    assert.ok(t.sent[0].text.includes(GROUP));
    assert.ok(t.sent[0].text.includes('grupo-b@g.us'));
    assert.match(t.sent[0].text, /Total: 3 grupos/);
    assert.doesNotMatch(t.sent[0].text, /📢 \*AVISO\*/);

    await t.handle('!aviso --dry outro teste', { senderJid: OWNER });
    assert.equal(providerCalls, 2);
    assert.equal(t.sent.length, 2);
    assert.equal(t.sent.some((item) => item.text.includes('📢 *AVISO*')), false);

    providerCalls = 0;
    await t.handle('!aviso --aqui mensagem local', { senderJid: OWNER });
    assert.equal(providerCalls, 0, '--aqui não deve consultar nem enviar aos outros grupos');
    assert.equal(t.sent.length, 4);
    const announcement = t.sent[2];
    const report = t.sent[3];
    assert.equal(announcement.jid, GROUP);
    assert.equal(announcement.text, '📢 *AVISO*\n\nmensagem local');
    assert.equal(report.jid, GROUP);
    assert.match(report.text, /Aviso enviado para 1 grupo/);
    assert.ok(t.sent.slice(2).every((item) => item.jid === GROUP));
  } finally {
    await t.cleanup();
  }
});

test('parseAvisoArgs preserva quebras de linha e parágrafos ao remover flags', () => {
  const body = 'Primeira linha\nSegunda linha\n\nParágrafo final';
  const parsed = parseAvisoArgs(`--aqui ${body}`);
  assert.equal(parsed.hereOnly, true);
  assert.equal(parsed.message, body);
  assert.equal(parseAvisoArgs(body).message, body);
});

test('!aviso --aqui Se o bot reagir com "🤐", sempre executa como comando e nunca cai na IA', async () => {
  let aiCalls = 0;
  setGroqFetch(() => { aiCalls++; }, 'resposta da ia');
  const t = await createHarness({
    routerOptions: {
      avisoDelayMs: 0,
      getActiveGroups: async () => ['outro@g.us'],
    },
  });
  try {
    // Com prefixo personalizado no grupo, o prefixo global (!) é ignorado de vez.
    t.db.setGroupPrefix(GROUP, '/');
    const phrase = 'Se o bot reagir com "🤐",';
    await t.handle(`!aviso --aqui ${phrase}`, {
      senderJid: OWNER,
      isBotMentioned: true,
    });
    await new Promise(setImmediate);
    assert.equal(aiCalls, 0, 'prefixo global ignorado não pode acionar a IA');
    assert.equal(t.sent.length, 0);

    await t.handle(`/aviso --aqui ${phrase}`, {
      senderJid: OWNER,
      isBotMentioned: true,
    });
    await new Promise(setImmediate);
    assert.equal(aiCalls, 0, 'comando /aviso não pode acionar a IA');
    assert.equal(t.sent[0].jid, GROUP);
    assert.equal(t.sent[0].text, `📢 *AVISO*\n\n${phrase}`);
    assert.match(t.sent[1].text, /Aviso enviado para 1 grupo/);
  } finally {
    globalThis.fetch = originalFetch;
    await t.cleanup();
  }
});

test('!aviso --aqui com Pisholau não cai na IA e preserva múltiplas linhas', async () => {
  let aiCalls = 0;
  let providerCalls = 0;
  setGroqFetch(() => { aiCalls++; }, 'resposta da ia');
  const t = await createHarness({
    routerOptions: {
      avisoDelayMs: 0,
      getActiveGroups: async () => {
        providerCalls++;
        return ['outro@g.us'];
      },
    },
  });
  try {
    const body = [
      'Aviso longo mencionando Pisholau no meio do texto',
      'segunda linha preservada',
      '',
      'terceiro parágrafo preservado',
    ].join('\n');

    await t.handle(`!aviso --aqui ${body}`, { senderJid: OWNER });
    await new Promise(setImmediate);
    assert.equal(aiCalls, 0, 'comando válido não pode acionar a IA por palavra-chave');
    assert.equal(providerCalls, 0, '--aqui não deve consultar os outros grupos');
    assert.equal(t.sent[0].jid, GROUP);
    assert.equal(t.sent[0].text, `📢 *AVISO*\n\n${body}`);
    assert.match(t.sent[1].text, /Aviso enviado para 1 grupo/);

    const sentBeforeMention = t.sent.length;
    await t.handle(`!aviso --aqui ${body}`, { senderJid: OWNER, isBotMentioned: true });
    await new Promise(setImmediate);
    assert.equal(aiCalls, 0, 'comando válido não pode acionar a IA por menção');
    assert.equal(t.sent[sentBeforeMention].text, `📢 *AVISO*\n\n${body}`);
  } finally {
    globalThis.fetch = originalFetch;
    await t.cleanup();
  }
});

test('!aviso sem --aqui preserva quebras de linha e continua enviando aos grupos ativos', async () => {
  let aiCalls = 0;
  let providerCalls = 0;
  setGroqFetch(() => { aiCalls++; }, 'resposta da ia');
  const activeGroups = ['grupo-a@g.us', GROUP, 'grupo-b@g.us'];
  const t = await createHarness({
    routerOptions: {
      avisoDelayMs: 0,
      getActiveGroups: async () => {
        providerCalls++;
        return activeGroups;
      },
    },
  });
  try {
    const body = 'Linha inicial com Pisholau\nlinha 2\n\nlinha 4';
    await t.handle(`!aviso ${body}`, { senderJid: OWNER });
    await new Promise(setImmediate);
    assert.equal(aiCalls, 0);
    assert.equal(providerCalls, 1);
    const preview = t.sent.at(-1);
    assert.equal(preview.jid, GROUP);
    assert.match(preview.text, /Confirmação de aviso/);
    assert.ok(preview.text.includes(body), 'prévia deve manter as quebras de linha');

    await t.router.handleReaction({
      transport: t.transport,
      groupJid: GROUP,
      targetMessageId: preview.keyId,
      emoji: '👍',
      senderJid: OWNER,
      senderAltJids: [],
    });
    const announcements = t.sent.filter((item) => item.text === `📢 *AVISO*\n\n${body}`);
    assert.deepEqual(announcements.map((item) => item.jid), activeGroups);
    assert.match(t.sent.at(-1).text, /Aviso enviado para 3 grupos/);
  } finally {
    globalThis.fetch = originalFetch;
    await t.cleanup();
  }
});

test('!aviso também é roteado como comando quando o prefixo global é outro', async () => {
  let aiCalls = 0;
  setGroqFetch(() => { aiCalls++; }, 'resposta da ia');
  const t = await createHarness({
    routerOptions: { prefix: '/', avisoDelayMs: 0 },
  });
  try {
    const body = 'Texto com Pisholau\noutra linha';
    await t.handle(`!aviso --aqui ${body}`, { senderJid: OWNER });
    await new Promise(setImmediate);
    assert.equal(aiCalls, 0);
    assert.equal(t.sent[0].text, `📢 *AVISO*\n\n${body}`);
  } finally {
    globalThis.fetch = originalFetch;
    await t.cleanup();
  }
});
