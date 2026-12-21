// Mescla perfis divididos entre @lid e @s.whatsapp.net. PARE O BOT antes de rodar.
//
//   node scripts/merge-profiles.js --dry-run     (simula numa cópia; não altera o banco)
//   node scripts/merge-profiles.js               (faz backup e mescla)
//   --db caminho.db        banco (padrão: DB_PATH do .env)
//   --pairs pares.json     pares manuais: [["123@lid", "5511999999999@s.whatsapp.net"]]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import Database from 'better-sqlite3';
import { config } from '../src/config.js';
import { createDatabase } from '../src/db/database.js';

const { values } = parseArgs({
  options: {
    'dry-run': { type: 'boolean', default: false },
    db: { type: 'string', default: config.dbPath },
    pairs: { type: 'string' },
  },
});

if (!fs.existsSync(values.db)) throw new Error(`banco não encontrado: ${values.db}`);
const pairs = values.pairs ? JSON.parse(fs.readFileSync(values.pairs, 'utf8')) : [];

const dryRun = values['dry-run'];
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const copy = dryRun
  ? path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pisholau-')), 'simulacao.db')
  : values.db.replace(/(\.db)?$/, `.backup-${stamp}.db`);

const source = new Database(values.db, { fileMustExist: true });
await source.backup(copy);
source.close();

const db = createDatabase(dryRun ? copy : values.db);
try {
  for (const pair of pairs) db.linkIdentity(pair);
  console.log(dryRun ? 'SIMULAÇÃO (o banco original não muda)' : `Backup criado em ${copy}`);
  console.log(`Pares pendentes: ${db.pendingLinks().length}`);
  const { merged, totals } = db.mergeLinkedProfiles();
  for (const { from, to, duplicateItems } of merged) {
    const extra = duplicateItems.length ? ` (itens comprados nos dois: ${duplicateItems.join(', ')})` : '';
    console.log(`  ${from} -> ${to}${extra}`);
  }
  console.log('Totais conferidos:', totals);
} finally {
  db.close();
  if (dryRun) fs.rmSync(path.dirname(copy), { recursive: true, force: true });
}
