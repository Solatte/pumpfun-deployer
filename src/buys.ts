import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { Connection, VersionedTransaction } from '@solana/web3.js';
import type { Config } from './config.js';
import type { WalletStore } from './wallets.js';
import type { TradeBuilder } from './pump-trades.js';
import type { SellStore } from './sells.js';
import { createHeliusSender, type SenderClient } from './helius-sender.js';

export type BuyIntent = { walletPublicKey: string; amountSol: number; delaySeconds: number; sellPercent: number; computeLimit?: number; computePrice?: number };
export type BuyJob = { id: number; idempotencyKey: string; mint: string; createSignature: string; walletPublicKey: string; amountSol: number; delaySeconds: number; sellPercent: number; computeLimit: number; computePrice: number; createConfirmedAt: number | null; state: string; buySignature: string | null; signedTransaction: Buffer | null; nextAttemptAt: number; error: string | null };
export const BUY_JOBS_SCHEMA = "CREATE TABLE IF NOT EXISTS buy_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, idempotency_key TEXT NOT NULL, mint TEXT NOT NULL, create_signature TEXT NOT NULL, wallet_public_key TEXT NOT NULL, amount_sol REAL NOT NULL, delay_seconds INTEGER NOT NULL, sell_percent REAL NOT NULL, compute_limit INTEGER NOT NULL DEFAULT 0, compute_price INTEGER NOT NULL DEFAULT 0, create_confirmed_at INTEGER, state TEXT NOT NULL DEFAULT 'awaiting_create', buy_signature TEXT, signed_transaction BLOB, next_attempt_at INTEGER NOT NULL DEFAULT 0, claimed_at INTEGER NOT NULL DEFAULT 0, error TEXT, UNIQUE(idempotency_key, wallet_public_key))";

export function createBuyStore(dataDir: string) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, 'deployer.sqlite'));
  fs.chmodSync(path.join(dataDir, 'deployer.sqlite'), 0o600);
  db.pragma('journal_mode = WAL');
  db.exec(BUY_JOBS_SCHEMA);
  const columns = db.pragma('table_info(buy_jobs)') as { name: string }[];
  if (!columns.some(column => column.name === 'compute_limit')) db.exec('ALTER TABLE buy_jobs ADD COLUMN compute_limit INTEGER NOT NULL DEFAULT 0');
  if (!columns.some(column => column.name === 'compute_price')) db.exec('ALTER TABLE buy_jobs ADD COLUMN compute_price INTEGER NOT NULL DEFAULT 0');
  const fields = 'id, idempotency_key AS idempotencyKey, mint, create_signature AS createSignature, wallet_public_key AS walletPublicKey, amount_sol AS amountSol, delay_seconds AS delaySeconds, sell_percent AS sellPercent, compute_limit AS computeLimit, compute_price AS computePrice, create_confirmed_at AS createConfirmedAt, state, buy_signature AS buySignature, signed_transaction AS signedTransaction, next_attempt_at AS nextAttemptAt, error';
  return {
    get(id: number) { return db.prepare(`SELECT ${fields} FROM buy_jobs WHERE id = ?`).get(id) as BuyJob | undefined; },
    list() { return db.prepare(`SELECT ${fields} FROM buy_jobs ORDER BY id DESC`).all() as BuyJob[]; },
    active() { return db.prepare(`SELECT ${fields} FROM buy_jobs WHERE state IN ('awaiting_create', 'scheduled', 'building', 'submitted') ORDER BY id`).all() as BuyJob[]; },
    confirmedCreate(id: number, timestamp: number) { db.prepare("UPDATE buy_jobs SET state = 'scheduled', create_confirmed_at = ? WHERE id = ? AND state = 'awaiting_create'").run(timestamp, id); },
    claim(id: number) { return db.prepare("UPDATE buy_jobs SET state = 'building', claimed_at = ? WHERE id = ? AND state = 'scheduled'").run(Date.now(), id).changes === 1; },
    retry(id: number, nextAttemptAt: number, error: string) { db.prepare("UPDATE buy_jobs SET state = 'scheduled', next_attempt_at = ?, error = ? WHERE id = ? AND state = 'building'").run(nextAttemptAt, error, id); },
    recoverBuilding() { db.prepare("UPDATE buy_jobs SET state = 'scheduled' WHERE state = 'building' AND buy_signature IS NULL AND claimed_at < ?").run(Date.now() - 120000); },
    submitted(id: number, signature: string, signed: Uint8Array) { return db.prepare("UPDATE buy_jobs SET state = 'submitted', buy_signature = ?, signed_transaction = ?, error = NULL WHERE id = ? AND state = 'building'").run(signature, Buffer.from(signed), id).changes === 1; },
    postponeRebroadcast(id: number) { db.prepare("UPDATE buy_jobs SET next_attempt_at = ? WHERE id = ? AND state = 'submitted'").run(Date.now() + 10000, id); },
    finish(id: number, state: 'confirmed' | 'failed' | 'expired' | 'cancelled', error: string | null = null) { db.prepare('UPDATE buy_jobs SET state = ?, signed_transaction = NULL, error = ? WHERE id = ?').run(state, error, id); }
  };
}

export type BuyStore = ReturnType<typeof createBuyStore>;
export type BuyRpc = Pick<Connection, 'getTransaction' | 'getSignatureStatuses' | 'isBlockhashValid'>;

export function createBuyWorker(config: Config, store: BuyStore, wallets: Pick<WalletStore, 'snapshot'>, trades: Pick<TradeBuilder, 'buildBuy'>, sells: Pick<SellStore, 'create'>, rpc: BuyRpc = new Connection(config.RPC_URL, config.CONFIRMATION), sender: SenderClient = createHeliusSender(config)) {
  let running = false;
  let cursor = 0;
  let backoffUntil = 0;
  const tick = async () => {
    if (running || Date.now() < backoffUntil) return;
    running = true;
    try {
      store.recoverBuilding();
      const jobs = store.active();
      const job = jobs.find(item => item.id > cursor) ?? jobs[0];
      if (job) for (const current of [job]) {
        cursor = current.id;
        try {
          if (current.state === 'submitted') {
            const tx = await rpc.getTransaction(current.buySignature!, { commitment: 'confirmed', maxSupportedTransactionVersion: 1 });
            if (tx?.meta?.err === null) {
              sells.create(current.idempotencyKey, current.mint, [{ walletPublicKey: current.walletPublicKey, buySignature: current.buySignature!, sellPercent: current.sellPercent }]);
              store.finish(current.id, 'confirmed');
            } else if (tx?.meta?.err) store.finish(current.id, 'failed', 'Buy transaction failed on chain');
            else if (current.signedTransaction && Date.now() >= current.nextAttemptAt) {
              const statuses = await rpc.getSignatureStatuses([current.buySignature!], { searchTransactionHistory: true });
              const status = statuses.value[0];
              if (status?.err) { store.finish(current.id, 'failed', 'Buy transaction failed on chain'); continue; }
              if (status) continue;
              const blockhash = VersionedTransaction.deserialize(current.signedTransaction).message.recentBlockhash;
              const validity = await rpc.isBlockhashValid(blockhash, { commitment: 'confirmed' });
              if (!validity.value) { store.finish(current.id, 'expired', 'Blockhash expired and signature has no RPC status; reconcile manually'); continue; }
              store.postponeRebroadcast(current.id);
              try { await sender.send(current.signedTransaction, current.buySignature!); }
              catch { /* Keep the signed transaction for inspection; never build another automatically. */ }
            }
            continue;
          }
          const wallet = wallets.snapshot().wallets.find(item => item.publicKey === current.walletPublicKey);
          if (!wallet) { store.finish(current.id, 'cancelled', 'Wallet removed'); continue; }
          if (current.state === 'awaiting_create') {
            const create = await rpc.getTransaction(current.createSignature, { commitment: 'confirmed', maxSupportedTransactionVersion: 1 });
            if (create?.meta?.err) store.finish(current.id, 'cancelled', 'Token creation failed on chain');
            else if (create?.meta?.err === null) store.confirmedCreate(current.id, create.blockTime ?? Math.floor(Date.now() / 1000));
            continue;
          }
          if (current.state !== 'scheduled' || current.createConfirmedAt === null || Date.now() < (current.createConfirmedAt + current.delaySeconds) * 1000 || Date.now() < current.nextAttemptAt || !store.claim(current.id)) continue;
          try {
            const bytes = await trades.buildBuy({ publicKey: wallet.publicKey, mint: current.mint, amountSol: current.amountSol, computeLimit: current.computeLimit, computePrice: current.computePrice });
            const tx = VersionedTransaction.deserialize(bytes);
            const required = tx.message.staticAccountKeys.slice(0, tx.message.header.numRequiredSignatures).map(key => key.toBase58());
            if (required.length !== 1 || required[0] !== wallet.publicKey || !tx.message.staticAccountKeys.some(key => key.toBase58() === current.mint)) throw new Error('Buy transaction does not match wallet and mint');
            const { signed, signature } = await sender.prepare(tx, [wallet.keypair], wallets.snapshot().jitoTipSol);
            if (!store.submitted(current.id, signature, signed)) continue;
            store.postponeRebroadcast(current.id);
            await sender.send(signed, signature);
          } catch (error) {
            if (store.get(current.id)?.state === 'building') store.retry(current.id, Date.now() + 5000, error instanceof Error ? error.message : 'Buy build failed');
          }
        } catch (error) {
          if (error instanceof Error && error.message.includes('429')) backoffUntil = Date.now() + 30000;
          console.error('Delayed buy check failed', current.id, error instanceof Error ? error.message : 'Unknown error');
        }
      }
    } finally { running = false; }
  };
  return { tick, start() { void tick(); const timer = setInterval(() => { void tick(); }, 3000); return () => clearInterval(timer); } };
}
