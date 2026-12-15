import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { Connection, VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import type { Config } from './config.js';
import type { WalletStore } from './wallets.js';
import type { PumpDevClient } from './pumpdev.js';

export type SellJob = { id: number; idempotencyKey: string; mint: string; walletPublicKey: string; buySignature: string; buyConfirmedAt: number | null; state: string; sellSignature: string | null; nextAttemptAt: number; error: string | null };
export type SellIntent = { walletPublicKey: string; buySignature: string; sellPercent: number };
export const SELL_JOBS_SCHEMA = "CREATE TABLE IF NOT EXISTS sell_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, idempotency_key TEXT NOT NULL, mint TEXT NOT NULL, wallet_public_key TEXT NOT NULL, buy_signature TEXT NOT NULL, buy_confirmed_at INTEGER, state TEXT NOT NULL DEFAULT 'awaiting_buy', sell_signature TEXT, next_attempt_at INTEGER NOT NULL DEFAULT 0, claimed_at INTEGER NOT NULL DEFAULT 0, error TEXT, UNIQUE(idempotency_key, wallet_public_key))";

export function createSellStore(dataDir: string) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, 'deployer.sqlite'));
  fs.chmodSync(path.join(dataDir, 'deployer.sqlite'), 0o600);
  db.pragma('journal_mode = WAL');
  db.exec(SELL_JOBS_SCHEMA);
  if (!(db.pragma('table_info(sell_jobs)') as { name: string }[]).some(column => column.name === 'claimed_at')) db.exec('ALTER TABLE sell_jobs ADD COLUMN claimed_at INTEGER NOT NULL DEFAULT 0');
  const row = db.prepare('SELECT id, idempotency_key AS idempotencyKey, mint, wallet_public_key AS walletPublicKey, buy_signature AS buySignature, buy_confirmed_at AS buyConfirmedAt, state, sell_signature AS sellSignature, next_attempt_at AS nextAttemptAt, error FROM sell_jobs WHERE id = ?');
  const all = db.prepare('SELECT id, idempotency_key AS idempotencyKey, mint, wallet_public_key AS walletPublicKey, buy_signature AS buySignature, buy_confirmed_at AS buyConfirmedAt, state, sell_signature AS sellSignature, next_attempt_at AS nextAttemptAt, error FROM sell_jobs ORDER BY id DESC');
  return {
    create(key: string, mint: string, intents: SellIntent[]) {
      const insert = db.prepare('INSERT OR IGNORE INTO sell_jobs (idempotency_key, mint, wallet_public_key, buy_signature) VALUES (?, ?, ?, ?)');
      db.transaction(() => { for (const intent of intents) if (intent.sellPercent > 0) insert.run(key, mint, intent.walletPublicKey, intent.buySignature); })();
    },
    get(id: number) { return row.get(id) as SellJob | undefined; },
    list() { return all.all() as SellJob[]; },
    active() { return (all.all() as SellJob[]).filter(job => ['awaiting_buy', 'scheduled', 'building', 'submitted'].includes(job.state)); },
    confirmedBuy(id: number, timestamp: number) { db.prepare("UPDATE sell_jobs SET state = 'scheduled', buy_confirmed_at = ? WHERE id = ? AND state = 'awaiting_buy'").run(timestamp, id); },
    claim(id: number) { return db.prepare("UPDATE sell_jobs SET state = 'building', claimed_at = ? WHERE id = ? AND state = 'scheduled'").run(Date.now(), id).changes === 1; },
    retry(id: number, nextAttemptAt: number, error: string) { db.prepare("UPDATE sell_jobs SET state = 'scheduled', next_attempt_at = ?, error = ? WHERE id = ? AND state = 'building'").run(nextAttemptAt, error, id); },
    recoverBuilding() { db.prepare("UPDATE sell_jobs SET state = 'scheduled' WHERE state = 'building' AND sell_signature IS NULL AND claimed_at < ?").run(Date.now() - 120000); },
    submitted(id: number, signature: string) { return db.prepare("UPDATE sell_jobs SET state = 'submitted', sell_signature = ?, error = NULL WHERE id = ? AND state = 'building'").run(signature, id).changes === 1; },
    finish(id: number, state: 'confirmed' | 'failed' | 'cancelled', error: string | null = null) { db.prepare('UPDATE sell_jobs SET state = ?, error = ? WHERE id = ?').run(state, error, id); }
  };
}

export type SellStore = ReturnType<typeof createSellStore>;
export type SellRpc = Pick<Connection, 'getTransaction' | 'sendRawTransaction'>;

export function createSellWorker(config: Config, store: SellStore, wallets: Pick<WalletStore, 'snapshot'>, pumpdev: Pick<PumpDevClient, 'createSell'>, rpc: SellRpc = new Connection(config.RPC_URL, config.CONFIRMATION)) {
  let running = false;
  let cursor = 0;
  let backoffUntil = 0;
  const tick = async () => {
    if (running || Date.now() < backoffUntil) return;
    running = true;
    try {
      store.recoverBuilding();
      const jobs = store.active().sort((a, b) => a.id - b.id);
      const job = jobs.find(item => item.id > cursor) ?? jobs[0];
      if (job) for (const current of [job]) {
        cursor = current.id;
        try {
          if (current.state === 'submitted') {
            const tx = await rpc.getTransaction(current.sellSignature!, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
            if (tx?.meta?.err === null) store.finish(current.id, 'confirmed');
            else if (tx?.meta?.err) store.finish(current.id, 'failed', 'Sell transaction failed on chain');
            continue;
          }
          const wallet = wallets.snapshot().wallets.find(item => item.publicKey === current.walletPublicKey);
          if (!wallet) { store.finish(current.id, 'cancelled', 'Wallet removed'); continue; }
          if (current.state === 'awaiting_buy') {
            const buy = await rpc.getTransaction(current.buySignature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
            if (buy?.meta?.err) store.finish(current.id, 'cancelled', 'Buy failed on chain');
            else if (buy?.meta?.err === null) store.confirmedBuy(current.id, buy.blockTime ?? Math.floor(Date.now() / 1000));
            continue;
          }
          if (current.state !== 'scheduled' || wallet.sellPercent === 0 || current.buyConfirmedAt === null || Date.now() < current.buyConfirmedAt * 1000 + wallet.sellHoldSeconds * 1000 || Date.now() < current.nextAttemptAt || !store.claim(current.id)) continue;
          try {
            const bytes = await pumpdev.createSell({ publicKey: wallet.publicKey, action: 'sell', mint: current.mint, amount: `${wallet.sellPercent}%`, denominatedInSol: 'false', slippage: config.SLIPPAGE, priorityFee: config.PRIORITY_FEE });
            const tx = VersionedTransaction.deserialize(bytes);
            const required = tx.message.staticAccountKeys.slice(0, tx.message.header.numRequiredSignatures).map(key => key.toBase58());
            if (required.length !== 1 || required[0] !== wallet.publicKey || !tx.message.staticAccountKeys.some(key => key.toBase58() === current.mint)) throw new Error('Sell transaction does not match wallet and mint');
            tx.sign([wallet.keypair]);
            const signature = bs58.encode(tx.signatures[0]);
            if (!store.submitted(current.id, signature)) continue;
            await rpc.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
          } catch (error) {
            if (store.get(current.id)?.state === 'building') store.retry(current.id, Date.now() + 5000, error instanceof Error ? error.message : 'Sell build failed');
          }
        } catch (error) {
          // Leave the durable job for the next poll if RPC is temporarily unavailable.
          if (error instanceof Error && error.message.includes('429')) backoffUntil = Date.now() + 30000;
          console.error('Auto-sell check failed', current.id, error instanceof Error ? error.message : 'Unknown error');
        }
      }
    } finally { running = false; }
  };
  return { tick, start() { store.recoverBuilding(); void tick(); const timer = setInterval(() => { void tick(); }, 3000); return () => clearInterval(timer); } };
}
