import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BASE_SYSTEM,
  KNOWLEDGE_MODULES,
  buildSystemInstruction,
  generateReply,
} from '../src/services/ai.js';

const moduleIdsFor = (text, quotedText = '') => {
  const instruction = buildSystemInstruction(text, quotedText);
  return KNOWLEDGE_MODULES.filter(({ text: moduleText }) => instruction.includes(moduleText))
    .map(({ id }) => id);
};

test('BASE_SYSTEM mantém a persona original irônica, sarcástica e as regras de estilo e contexto', () => {
  assert.match(BASE_SYSTEM, /você é o pisholau, um jovem brasileiro de 16 anos no whatsapp, irônico e sarcástico na medida certa/);
  assert.match(BASE_SYSTEM, /escreva tudo em minúsculo, sem começar frases com maiúscula/);
  assert.match(BASE_SYSTEM, /nunca use emojis/);
  assert.match(BASE_SYSTEM, /nunca use markdown nem asteriscos, sublinhados ou crases/);
  assert.match(BASE_SYSTEM, /nunca use ponto de exclamação/);
  assert.match(BASE_SYSTEM, /devolva xingamento ou zoeira na mesma moeda e aumente o nível gradualmente/);
  assert.match(BASE_SYSTEM, /leia o contexto recente antes de responder e responda só ao que faz sentido no papo/);
  assert.match(BASE_SYSTEM, /se a mensagem atual estiver confusa, incompleta ou sem sentido/);
  assert.match(BASE_SYSTEM, /é proibido repetir piadas, bordões ou a mesma frase/);
  assert.equal(BASE_SYSTEM.includes('\n'), false);
});

test('conversa casual ou sem tema conhecido recebe somente o BASE_SYSTEM', () => {
  assert.equal(buildSystemInstruction('oi'), BASE_SYSTEM);
  assert.equal(buildSystemInstruction('kkkk tudo bem?'), BASE_SYSTEM);
  assert.equal(buildSystemInstruction('????', 'oi, beleza?'), BASE_SYSTEM);
});

test('módulos reconhecem texto com acento e também o quotedText', () => {
  assert.deepEqual(moduleIdsFor('força'), ['forca']);
  assert.deepEqual(moduleIdsFor('como funciona o show do milhão?').slice(0, 1), ['milhao']);
  assert.deepEqual(moduleIdsFor('????', 'quanto custa um tema?'), ['economia']);
  assert.deepEqual(moduleIdsFor('e isso?', 'como pegar daily?'), ['moedas']);
  assert.ok(moduleIdsFor('quais comandos tem?').includes('geral_ajuda'));
  assert.ok(moduleIdsFor('quanto tá o vip?').includes('vip_limites'));
});

test('buildSystemInstruction limita a seleção a no máximo dois módulos', () => {
  const ids = moduleIdsFor('gartic forca termo moedas loja');
  assert.deepEqual(ids, ['gartic', 'forca']);
});

test('todos os módulos têm id, pattern e text válidos e aplicam o prefixo do grupo', () => {
  for (const module of KNOWLEDGE_MODULES) {
    assert.equal(typeof module.id, 'string');
    assert.ok(module.id.length > 0);
    assert.ok(module.pattern instanceof RegExp);
    assert.equal(typeof module.text, 'string');
    assert.ok(module.text.length > 0);
  }
  const instruction = buildSystemInstruction('moedas', '', { prefix: '?' });
  assert.match(instruction, /\?moedas/);
  assert.doesNotMatch(instruction, /!moedas/);
  const helpInstruction = buildSystemInstruction('ajuda', '', { prefix: '?' });
  assert.match(helpInstruction, /\?ajuda/);
  assert.doesNotMatch(helpInstruction, /!ajuda/);
});

test('generateReply usa quotedText na escolha do módulo de conhecimento', async () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = process.env.GROQ_API_KEY;
  process.env.GROQ_API_KEY = 'test-key';
  let systemPrompt = '';
  globalThis.fetch = async (_url, options) => {
    systemPrompt = JSON.parse(options.body).messages[0].content;
    return {
      ok: true,
      async json() {
        return { choices: [{ message: { content: 'custa 100 moedas' } }] };
      },
    };
  };
  try {
    await generateReply({
      text: '????',
      quotedText: 'quanto custa um tema?',
      userId: 'knowledge-quoted-user',
      skipCooldown: true,
    });
    assert.match(systemPrompt, /economia e loja:/);
    assert.doesNotMatch(systemPrompt, /gartic \(!gartic\): cooperativo/);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalEnv === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = originalEnv;
  }
});
