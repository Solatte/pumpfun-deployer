import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { DeployResult } from './types.js';
import { SELL_JOBS_SCHEMA, type SellIntent } from './sells.js';
import { BUY_JOBS_SCHEMA, type BuyIntent } from './buys.js';

export type RequestAudit = {
  idempotencyKey: string;
  requestHash: string;
  request: Record<string, unknown>;
};

export type BundleSubmission = {
  key: string;
  requestHash: string;
  mint: string;
  signatures: string[];
  metadataUri: string;
  buyAmountSol: number;
  bundleId?: string;
};

export type IdempotencyStore = {
  get(key: string): { requestHash: string; result: DeployResult } | undefined;
  save(key: string, requestHash: string, result: DeployResult): void;
  logRequest(audit: RequestAudit): void;
  getSubmission(key: string): BundleSubmission | undefined;
  reserveSubmission(submission: BundleSubmission, sellIntents?: SellIntent[], buyIntents?: BuyIntent[]): void;
  setBundleId(key: string, bundleId: string): void;
};

function submissionFromRow(row: { key: string; request_hash: string; mint: string | null; signatures_json: string | null; metadata_uri: string | null; buy_amount_sol: number | null; bundle_id: string | null } | undefined): BundleSubmission | undefined {
  if (!row) return undefined;
  return { key: row.key, requestHash: row.request_hash, mint: row.mint ?? '', signatures: row.signatures_json ? JSON.parse(row.signatures_json) as string[] : [], metadataUri: row.metadata_uri ?? '', buyAmountSol: row.buy_amount_sol ?? 0, ...(row.bundle_id ? { bundleId: row.bundle_id } : {}) };
}

export function readBundleSubmission(dataDir: string, key: string): BundleSubmission | undefined {
  const db = new Database(path.join(dataDir, 'deployer.sqlite'), { readonly: true, fileMustExist: true });
  try { return submissionFromRow(db.prepare('SELECT * FROM uncertain_submission WHERE key = ?').get(key) as Parameters<typeof submissionFromRow>[0]); }
  finally { db.close(); }
}

export function createIdempotencyStore(dataDir: string): IdempotencyStore {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, 'deployer.sqlite'));
  fs.chmodSync(path.join(dataDir, 'deployer.sqlite'), 0o600);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE IF NOT EXISTS idempotency (key TEXT PRIMARY KEY, request_hash TEXT NOT NULL, result_json TEXT NOT NULL, created_at TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS request_log (id INTEGER PRIMARY KEY AUTOINCREMENT, idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL, request_json TEXT NOT NULL, received_at TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS uncertain_submission (key TEXT PRIMARY KEY, request_hash TEXT NOT NULL, created_at TEXT NOT NULL)');
  db.exec(SELL_JOBS_SCHEMA);
  const sellColumns = db.pragma('table_info(sell_jobs)') as { name: string }[];
  if (!sellColumns.some(column => column.name === 'sell_strategy')) db.exec('ALTER TABLE sell_jobs ADD COLUMN sell_strategy INTEGER NOT NULL DEFAULT 1');
  db.exec(BUY_JOBS_SCHEMA);
  const buyColumns = db.pragma('table_info(buy_jobs)') as { name: string }[];
  if (!buyColumns.some(column => column.name === 'compute_limit')) db.exec('ALTER TABLE buy_jobs ADD COLUMN compute_limit INTEGER NOT NULL DEFAULT 0');
  if (!buyColumns.some(column => column.name === 'compute_price')) db.exec('ALTER TABLE buy_jobs ADD COLUMN compute_price INTEGER NOT NULL DEFAULT 0');
  const columns = db.pragma('table_info(uncertain_submission)') as { name: string }[];
  for (const [name, type] of [['mint', 'TEXT'], ['signatures_json', 'TEXT'], ['metadata_uri', 'TEXT'], ['buy_amount_sol', 'REAL'], ['bundle_id', 'TEXT']]) {
    if (!columns.some(column => column.name === name)) db.exec(`ALTER TABLE uncertain_submission ADD COLUMN ${name} ${type}`);
  }
  const read = db.prepare('SELECT request_hash, result_json FROM idempotency WHERE key = ?');
  const write = db.prepare('INSERT OR IGNORE INTO idempotency (key, request_hash, result_json, created_at) VALUES (?, ?, ?, ?)');
  const log = db.prepare('INSERT INTO request_log (idempotency_key, request_hash, request_json, received_at) VALUES (?, ?, ?, ?)');
  const uncertain = db.prepare('SELECT * FROM uncertain_submission WHERE key = ?');
  const reserve = db.prepare('INSERT INTO uncertain_submission (key, request_hash, created_at, mint, signatures_json, metadata_uri, buy_amount_sol) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const insertSell = db.prepare('INSERT OR IGNORE INTO sell_jobs (idempotency_key, mint, wallet_public_key, buy_signature, sell_strategy) VALUES (?, ?, ?, ?, 2)');
  const insertBuy = db.prepare('INSERT OR IGNORE INTO buy_jobs (idempotency_key, mint, create_signature, wallet_public_key, amount_sol, delay_seconds, sell_percent, compute_limit, compute_price) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const reserveWithSells = db.transaction((submission: BundleSubmission, intents: SellIntent[], buyIntents: BuyIntent[]) => {
    reserve.run(submission.key, submission.requestHash, new Date().toISOString(), submission.mint, JSON.stringify(submission.signatures), submission.metadataUri, submission.buyAmountSol);
    const tradeJobKey = `${submission.key}:${submission.mint}`;
    for (const intent of intents) if (intent.sellPercent > 0) insertSell.run(tradeJobKey, submission.mint, intent.walletPublicKey, intent.buySignature);
    for (const intent of buyIntents) insertBuy.run(tradeJobKey, submission.mint, submission.signatures[0], intent.walletPublicKey, intent.amountSol, intent.delaySeconds, intent.sellPercent, intent.computeLimit ?? 0, intent.computePrice ?? 0);
  });
  const setBundle = db.prepare('UPDATE uncertain_submission SET bundle_id = ? WHERE key = ?');
  return {
    get(key) {
      const row = read.get(key) as { request_hash: string; result_json: string } | undefined;
      return row ? { requestHash: row.request_hash, result: JSON.parse(row.result_json) as DeployResult } : undefined;
    },
    save(key, requestHash, result) {
      write.run(key, requestHash, JSON.stringify(result), new Date().toISOString());
    },
    logRequest(audit) {
      log.run(audit.idempotencyKey, audit.requestHash, JSON.stringify(audit.request), new Date().toISOString());
    },
    getSubmission(key) { return submissionFromRow(uncertain.get(key) as Parameters<typeof submissionFromRow>[0]); },
    reserveSubmission(submission, intents = [], buyIntents = []) { reserveWithSells(submission, intents, buyIntents); },
    setBundleId(key, bundleId) { setBundle.run(bundleId, key); }
  };
}
