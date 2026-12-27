import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const normalize = (word) =>
  word
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
const isFiveLetters = (word) => /^[a-z]{5}$/.test(word);
const RESPOSTAS_BLOCKLIST = new Set([
  'jesus', 'maria', 'bruno', 'diogo', 'joana', 'laura', 'mauro', 'elena', 'silva', 'nunes',
  'braga', 'sousa', 'moura', 'abreu', 'pires', 'cunha', 'bento', 'chico', 'cesar', 'celso',
  'julio', 'marta', 'diana', 'helio', 'simao', 'luzia', 'judas', 'lucio', 'lauro', 'dante',
  'romeu', 'dunga', 'erica', 'romao', 'italo', 'celio', 'oscar', 'weber', 'henry', 'tarso',
  'bessa', 'veiga', 'couto', 'fraga', 'mafra', 'roque', 'siena', 'crato', 'amaro', 'vasco',
  'penha', 'bangu', 'gavea', 'tiete', 'cotia', 'angra', 'barao', 'santa', 'santo',
  'goias', 'ceara', 'piaui', 'amapa', 'china', 'japao', 'chile', 'egito', 'india', 'siria',
  'congo', 'guine', 'macau', 'timor', 'cairo', 'milao', 'bauru', 'tatui', 'araxa', 'coxim',
  'pirai', 'guacu', 'avila', 'troia', 'babel', 'aries', 'venus', 'urano', 'marte',
  'light', 'black', 'login', 'flash', 'mouse', 'drive', 'laser', 'green', 'queen', 'stand',
  'blues', 'spray', 'slide', 'short', 'clean', 'staff', 'break', 'blush', 'grill', 'hobby',
  'rally', 'front', 'paper', 'close', 'lobby', 'round', 'swing', 'coach', 'match', 'cover',
  'prime', 'relax', 'still', 'mixer', 'timer', 'derby', 'ferry', 'buggy', 'error', 'train',
  'trial', 'reich', 'hacer', 'amore', 'drink', 'strip', 'remix', 'pixel', 'cache', 'nylon',
  'jeans', 'sushi', 'bacon', 'steak', 'botox', 'xerox', 'reiki', 'apart', 'decor', 'alter',
  'curry', 'gnome', 'jumbo', 'modem', 'toner', 'drone',
  'facto', 'tecto', 'recta', 'ibope', 'aedes', 'caput', 'loica', 'tesao', 'seios', 'orgia',
  'fezes', 'urina', 'trans', 'novel', 'carte', 'xango', 'jeova', 'oxala',
  'input', 'blast', 'modus', 'logon', 'twist', 'chili', 'ethos', 'trace', 'catch', 'drops',
  'sheik', 'lycra', 'kraft', 'coupe', 'honor', 'blend', 'suede', 'crush', 'penny', 'quito',
  'creta', 'aruba', 'parma', 'jatai', 'avare', 'ceres', 'vanda', 'alana', 'leone', 'jango',
  'odeon', 'caico',
]);

const [lexicoText, icfText, negativasText, conjugacoesText] = await Promise.all([
  readFile(path.join(root, 'lexico'), 'utf8'),
  readFile(path.join(root, 'icf'), 'utf8'),
  readFile(path.join(root, 'negativas'), 'utf8'),
  readFile(path.join(root, 'conjugações'), 'utf8'),
]);

const lexicoSourceWords = lexicoText
  .split(/\r?\n/)
  .map((word) => normalize(word.trim()));
const lexicoWords = new Set(
  lexicoSourceWords
    .filter(isFiveLetters),
);
const conjugatedWords = conjugacoesText
  .split(/\r?\n/)
  .map((word) => normalize(word.trim()))
  .filter(isFiveLetters);
const negativeWords = new Set(
  negativasText
    .split(/\r?\n/)
    .map((word) => normalize(word.trim()))
    .filter(isFiveLetters),
);
const pluralBlocklist = new Set([
  'isso', 'esse', 'este', 'isto', 'tudo', 'nada', 'cada', 'como', 'onde',
  'aqui', 'hoje', 'logo', 'cedo', 'fora', 'para', 'pela', 'pelo', 'ante', 'apos',
]);
const generatedPlurals = new Set(
  lexicoSourceWords
    .filter((word) => /^[a-z]{3}[aeiou]$/.test(word) && !pluralBlocklist.has(word))
    .map((word) => `${word}s`)
    .filter((word) => !negativeWords.has(word)),
);
const icfWords = new Set();
const frequencies = new Map();

for (const [index, line] of icfText.split(/\r?\n/).entries()) {
  if (!line.trim()) continue;
  const match = line.match(/^(.+),\s*(-?\d+(?:\.\d+)?)\s*$/);
  if (!match) throw new Error(`Formato inválido em icf na linha ${index + 1}`);

  const word = normalize(match[1].trim());
  const frequency = Number(match[2]);
  if (!Number.isFinite(frequency)) throw new Error(`Frequência inválida em icf na linha ${index + 1}`);
  if (isFiveLetters(word)) icfWords.add(word);
  if (!isFiveLetters(word) || !lexicoWords.has(word) || negativeWords.has(word)) continue;
  if (!frequencies.has(word) || frequency < frequencies.get(word)) {
    frequencies.set(word, frequency);
  }
}

const validWords = new Set([
  ...lexicoWords,
  ...conjugatedWords,
  ...icfWords,
  ...generatedPlurals,
]);
const validList = [...validWords].sort();

const answers = [...frequencies]
  .filter(([word]) => !RESPOSTAS_BLOCKLIST.has(word))
  .sort(([wordA, frequencyA], [wordB, frequencyB]) =>
    frequencyA - frequencyB || (wordA < wordB ? -1 : wordA > wordB ? 1 : 0),
  )
  .slice(0, 1000)
  .map(([word]) => word);

const dataDirectory = path.join(root, 'data');
await mkdir(dataDirectory, { recursive: true });
await Promise.all([
  writeFile(path.join(dataDirectory, 'termo-validas.json'), `${JSON.stringify(validList, null, 2)}\n`),
  writeFile(path.join(dataDirectory, 'termo-respostas.json'), `${JSON.stringify(answers, null, 2)}\n`),
]);

console.log(`Geradas ${validList.length} palavras válidas e ${answers.length} respostas.`);
