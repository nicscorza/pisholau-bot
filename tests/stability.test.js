import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDatabase } from '../src/db/database.js';
import { GameManager } from '../src/core/gameManager.js';
import { createRouter } from '../src/core/router.js';
import { createBackupService } from '../src/services/backup.js';
import { createErrorNotifier } from '../src/services/errorNotifier.js';
import { createTempCleanup } from '../src/services/tempCleanup.js';
import { createCooldownLimiter } from '../src/utils/cooldown.js';

const OWNER = '5511999990000@s.whatsapp.net';
const ALICE = '5511999990002@s.whatsapp.net';
const GROUP = 'stability@g.us';

test('cooldown limiter bloqueia até expirar e informa o tempo restante', () => {
  let now = 1_000;
  const limiter = createCooldownLimiter({ now: () => now });
  assert.deepEqual(limiter.hit('media|alice', 20_000), { limited: false, remainingMs: 0 });
  assert.deepEqual(limiter.hit('media|alice', 20_000), { limited: true, remainingMs: 20_000 });
  now += 7_500;
  assert.deepEqual(limiter.hit('media|alice', 20_000), { limited: true, remainingMs: 12_500 });
  now += 12_500;
  assert.deepEqual(limiter.hit('media|alice', 20_000), { limited: false, remainingMs: 0 });
});

test('backup seguro copia o SQLite, envia documento ao dono e respeita o horário diário', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pisholau-test-backup-'));
  const dbPath = path.join(dir, 'pisholau.db');
  const db = createDatabase(dbPath);
  try {
    db.setBio(GROUP, ALICE, 'bio-teste');
    const sent = [];
    const service = createBackupService({
      db,
      dbPath,
      backupDir: path.join(dir, 'backups'),
      ownerJid: OWNER,
      getTransport: () => ({
        async sendDocument(...args) {
          sent.push(args);
          return true;
        },
      }),
      hour: 4,
      minute: 0,
      timeZone: 'America/Sao_Paulo',
    });

    const result = await service.run({ reason: 'manual' });
    assert.equal(result.ok, true);
    assert.ok(result.path && existsSync(result.path));
    assert.ok(result.size > 0);
    assert.equal(result.sent, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0][0], OWNER);
    assert.equal(sent[0][1], result.path);

    const copy = createDatabase(result.path);
    try {
      assert.equal(copy.getBio(GROUP, ALICE), 'bio-teste');
    } finally {
      copy.close();
    }

    // 03:59 em São Paulo ainda não vence; 04:00 vence uma única vez no dia.
    assert.equal(service.isDue(new Date('2026-01-01T06:59:00Z')), false);
    assert.equal(service.isDue(new Date('2026-01-01T07:00:00Z')), true);
    assert.equal(service.isDue(new Date('2026-01-01T07:05:00Z')), false);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('limpeza periódica remove temporários antigos e preserva recentes e protegidos', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pisholau-test-cleanup-'));
  try {
    const oldDir = path.join(root, 'pisholau-old');
    const newDir = path.join(root, 'pisholau-new');
    const otherDir = path.join(root, 'outro-old');
    const protectedDir = path.join(root, 'pisholau-protected');
    await Promise.all([oldDir, newDir, otherDir, protectedDir].map((dir) => mkdir(dir)));
    await writeFile(path.join(oldDir, 'resto.tmp'), 'x');
    await writeFile(path.join(protectedDir, 'banco.db'), 'nao apagar');
    const oldDate = new Date(Date.now() - 10 * 60_000);
    for (const target of [oldDir, otherDir, protectedDir, path.join(oldDir, 'resto.tmp')]) {
      await utimes(target, oldDate, oldDate);
    }

    const cleanup = createTempCleanup({
      tempDir: root,
      prefixes: ['pisholau-'],
      maxAgeMs: 60_000,
      protectedPaths: [protectedDir],
      logger: { info() {}, warn() {}, error() {} },
    });
    const result = await cleanup.run();
    assert.equal(result.removed, 1);
    assert.equal(existsSync(oldDir), false);
    assert.equal(existsSync(newDir), true);
    assert.equal(existsSync(otherDir), true);
    assert.equal(existsSync(path.join(protectedDir, 'banco.db')), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('avisos de erro têm throttle para não inundar o PV do dono', async () => {
  let clock = 1_000;
  const sent = [];
  const notifier = createErrorNotifier({
    ownerJid: OWNER,
    getTransport: () => ({
      async sendText(jid, text) {
        sent.push({ jid, text });
        return true;
      },
    }),
    repeatWindowMs: 60_000,
    minIntervalMs: 0,
    now: () => clock,
    logger: { info() {}, warn() {}, error() {} },
  });

  const first = await notifier.notify(new Error('falha repetida'), {
    source: 'comando !dl',
    chatJid: GROUP,
  });
  assert.equal(first.sent, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].jid, OWNER);
  assert.match(sent[0].text, /Origem: comando !dl/);
  assert.match(sent[0].text, new RegExp(GROUP.replace('.', '\\.')));
  assert.match(sent[0].text, /falha repetida/);

  clock += 5_000;
  const repeated = await notifier.notify(new Error('falha repetida'), {
    source: 'comando !dl',
    chatJid: GROUP,
  });
  assert.equal(repeated.sent, false);
  assert.equal(repeated.suppressed, true);
  assert.equal(sent.length, 1);

  clock += 60_000;
  const later = await notifier.notify(new Error('falha repetida'), {
    source: 'comando !dl',
    chatJid: GROUP,
  });
  assert.equal(later.sent, true);
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /Repetições suprimidas: 1/);
});

async function createHarness(routerOptions = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pisholau-test-router-'));
  process.env.OWNER_JID = OWNER;
  const db = createDatabase(':memory:');
  const gameManager = new GameManager();
  const sent = [];
  const errors = [];
  const transport = {
    async sendText(jid, text, mentions = [], quoted = null) {
      sent.push({ jid, text, mentions, quoted });
      return true;
    },
    async sendTextAndGetKey(jid, text) {
      sent.push({ jid, text });
      return { remoteJid: jid, id: 'm-1', fromMe: true };
    },
    async sendSticker() {
      return true;
    },
    async editText() {
      return true;
    },
    isConnected: () => true,
  };
  const router = createRouter({
    games: [],
    gameManager,
    db,
    cooldownMs: 0,
    pendingAiMentionsPath: path.join(dir, 'pending.json'),
    autoResponsesPath: path.join(dir, 'auto.json'),
    vipPhotosDir: path.join(dir, 'perfil_vip'),
    onError: (payload) => errors.push(payload),
    ...routerOptions,
  });
  let seq = 0;
  const handle = (text, overrides = {}) => router.handle({
    transport,
    groupJid: GROUP,
    senderJid: ALICE,
    senderName: 'Alice',
    text,
    key: { id: `k-${++seq}` },
    msg: { message: { conversation: text } },
    isGroup: true,
    ...overrides,
  });
  return {
    db,
    sent,
    errors,
    handle,
    async cleanup() {
      gameManager.endAll();
      db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test('comandos pesados respeitam cooldown por usuário, avisam segundos e isentam o dono', async () => {
  const t = await createHarness({ heavyCommandCooldownMs: 20_000 });
  try {
    await t.handle('!dl');
    assert.match(t.sent.at(-1).text, /Use:/);

    await t.handle('!dl');
    assert.match(t.sent.at(-1).text, /Aguarde \*\d+s\* para usar esse comando/);

    await t.handle('!dl', { senderJid: OWNER, senderName: 'Nícolas' });
    assert.match(t.sent.at(-1).text, /Use:/);
    await t.handle('!dl', { senderJid: OWNER, senderName: 'Nícolas' });
    assert.match(t.sent.at(-1).text, /Use:/);
  } finally {
    await t.cleanup();
  }
});

test('!backup e !status/!saude são exclusivos do dono e usam os serviços configurados', async () => {
  const backupCalls = [];
  const t = await createHarness({
    triggerBackup: async (options) => {
      backupCalls.push(options);
      return { ok: true, fileName: 'pisholau-teste.db', size: 4096, sent: true };
    },
    runDiagnostics: async () => ({
      uptimeSeconds: 65,
      rssBytes: 104_857_600,
      dbSizeBytes: 2_048,
      disk: { freeBytes: 1_048_576, totalBytes: 10_485_760 },
      tools: {
        ytDlp: { ok: true, version: '2026.01.01' },
        ffmpeg: { ok: true, version: '6.1' },
      },
      connected: true,
    }),
  });
  try {
    await t.handle('!backup');
    assert.match(t.sent.at(-1).text, /Apenas o dono/);
    await t.handle('!status');
    assert.match(t.sent.at(-1).text, /Apenas o dono/);

    await t.handle('!backup', { senderJid: OWNER, senderName: 'Nícolas' });
    assert.match(t.sent.at(-1).text, /pisholau-teste\.db/);
    assert.match(t.sent.at(-1).text, /Enviado no seu PV/);
    assert.equal(backupCalls.at(-1).reason, 'manual');

    await t.handle('!status', { senderJid: OWNER, senderName: 'Nícolas' });
    const status = t.sent.at(-1).text;
    assert.match(status, /Uptime: \*1min 5s\*/);
    assert.match(status, /RAM: \*100 MB\*/);
    assert.match(status, /Banco: \*2\.00 KB\*/);
    assert.match(status, /Disco: \*1\.00 MB livres\*/);
    assert.match(status, /yt-dlp: \*ok \(2026\.01\.01\)\*/);
    assert.match(status, /ffmpeg: \*ok \(6\.1\)\*/);
    assert.match(status, /WhatsApp: \*conectado\*/);

    await t.handle('!saude', { senderJid: OWNER, senderName: 'Nícolas' });
    assert.equal(t.sent.at(-1).text, status);
  } finally {
    await t.cleanup();
  }
});

test('erro no comando é repassado ao notificador com comando e chat', async () => {
  const t = await createHarness();
  try {
    const transport = {
      async sendText() { return true; },
      isConnected: () => true,
    };
    // !ping depende de sendTextAndGetKey; sem ele o comando lança erro e o handle captura.
    await t.handle('!ping', { transport });
    assert.equal(t.errors.length, 1);
    assert.equal(t.errors[0].command, '!ping');
    assert.equal(t.errors[0].chatJid, GROUP);
    assert.match(String(t.errors[0].error?.message), /sendTextAndGetKey/);
  } finally {
    await t.cleanup();
  }
});
