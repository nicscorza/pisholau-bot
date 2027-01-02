// Dados do sistema econômico: empregos, limites de apostas e Mini-Bolsa.

export const MAX_BET = 5_000;
export const DEFAULT_JOB_ID = 'panfleteiro';

export const JOBS = [
  { id: 'panfleteiro', number: 1, name: 'Panfleteiro/Bico', minLevel: 1, cost: 0, work: [50, 100], crime: [200, 300] },
  { id: 'entregador', number: 2, name: 'Entregador de App', minLevel: 3, cost: 400, work: [120, 200], crime: [300, 450] },
  { id: 'barbeiro', number: 3, name: 'Barbeiro/Cabeleireiro', minLevel: 6, cost: 1_200, work: [250, 400], crime: [450, 700] },
  { id: 'chef', number: 4, name: 'Chef de Restaurante', minLevel: 10, cost: 3_000, work: [450, 700], crime: [700, 1_100] },
  { id: 'franquia', number: 5, name: 'Dono de Franquia', minLevel: 15, cost: 7_500, work: [800, 1_200], crime: [1_100, 1_700] },
  { id: 'magnata', number: 6, name: 'Magnata/Herdeiro', minLevel: 20, cost: 18_000, work: [1_500, 2_200], crime: [1_800, 2_800] },
];

export const WORK_PHRASES = [
  'O Pisholau passou o dia na correria e o pagamento caiu na conta.',
  'Trabalho entregue, chefe satisfeito e um café grátis de quebra.',
  'Você fez o serviço direito e ainda ouviu elogio do Pisholau.',
  'Suou a camisa, mas o Pix do trampo caiu na hora.',
  'O Pisholau fingiu que fiscalizou e liberou seu pagamento.',
];

export const CRIME_WIN_PHRASES = [
  'O plano saiu melhor que o esperado e o Pisholau assobiou disfarçado.',
  'Você passou despercebido e a carteira alheia ficou mais leve.',
  'O Pisholau olhou pro lado na hora exata. Golpe aplicado.',
  'Missão cumprida com estilo duvidoso e lucro garantido.',
];

export const CRIME_FAIL_PHRASES = [
  'Deu ruim: o Pisholau te flagrou e ainda cobrou a multa.',
  'O plano era bom, mas o Pisholau estava de olho. Multa aplicada.',
  'Você tropeçou na fuga e pagou a taxa de vergonha alheia.',
  'A vítima percebeu, o Pisholau riu e seu bolso pagou a conta.',
];

export const MARKET_INTERVAL_MS = 60 * 60 * 1_000;

export const MARKET_ASSETS = [
  {
    code: 'TES',
    name: 'Tesouro Pisholau',
    initialPrice: 100,
    minVar: 1,
    maxVar: 3,
    news: [
      { text: 'Tesouro Pisholau rende juros de fofoca e nunca desce.', bias: 0.7 },
      { text: 'Pisholau guardou moedas no cofrinho e o Tesouro agradeceu.', bias: 0.2 },
      { text: 'Analistas garantem: o Tesouro Pisholau é o porto seguro do grupo.', bias: 0.5 },
    ],
  },
  {
    code: 'LAN',
    name: 'Lanches do Bairro',
    initialPrice: 50,
    minVar: -4,
    maxVar: 6,
    news: [
      { text: 'Promoção de pastel no bairro lotou a fila dos lanches.', bias: 0.8 },
      { text: 'O pão de ontem veio duro e as vendas caíram.', bias: -0.8 },
      { text: 'Novo molho da casa virou assunto e atraiu clientes.', bias: 0.4 },
      { text: 'Motoboy de férias atrasou entregas e esfriou o lanche.', bias: -0.5 },
    ],
  },
  {
    code: 'FUT',
    name: 'Arena Fut',
    initialPrice: 25,
    minVar: -10,
    maxVar: 14,
    news: [
      { text: 'Pelada do grupo lotou a Arena Fut e o caixa agradeceu.', bias: 0.8 },
      { text: 'Chuva cancelou o racha e a Arena Fut ficou vazia.', bias: -0.8 },
      { text: 'Golaço de bicicleta viralizou e aumentou a procura.', bias: 0.5 },
      { text: 'Bola murcha e arbitragem polêmica espantaram o pessoal.', bias: -0.6 },
    ],
  },
  {
    code: 'PSC',
    name: 'PishoCoin',
    initialPrice: 10,
    minVar: -25,
    maxVar: 35,
    news: [
      { text: 'PishoCoin bombou no grupo depois de um tweet do Pisholau.', bias: 0.9 },
      { text: 'Rumor de golpe fez o PishoCoin derreter em minutos.', bias: -0.9 },
      { text: 'Influencer misterioso falou bem da PishoCoin e o preço disparou.', bias: 0.6 },
      { text: 'Pisholau disse que não entende nada de cripto e o mercado tremeu.', bias: -0.5 },
      { text: 'Hype aleatório dominou o chat e a PishoCoin subiu junto.', bias: 0.35 },
    ],
  },
];

export const jobByIdOrNumber = (value) => {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) {
    const number = Number(raw);
    return JOBS.find((job) => job.number === number) ?? null;
  }
  const normalize = (text) => String(text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  const key = normalize(raw);
  return JOBS.find((job) =>
    normalize(job.id) === key || normalize(job.name) === key || normalize(job.name).startsWith(key)) ?? null;
};

export const marketAssetByCode = (code) =>
  MARKET_ASSETS.find((asset) => asset.code === String(code ?? '').trim().toUpperCase()) ?? null;

export function rollMarketVariation(asset, bias, random = Math.random) {
  const mid = (asset.minVar + asset.maxVar) / 2;
  const span = (asset.maxVar - asset.minVar) / 2;
  const noise = (random() * 2 - 1) * span * 0.35;
  const raw = mid + bias * span * 0.55 + noise;
  const clamped = Math.min(asset.maxVar, Math.max(asset.minVar, raw));
  return Math.round(clamped * 100) / 100;
}

export const randomInt = (min, max, random = Math.random) =>
  Math.floor(random() * (max - min + 1)) + min;
