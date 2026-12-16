import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { Connection, PublicKey, VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import type { Config } from './config.js';
import type { LaunchWallet, WalletStore } from './wallets.js';
import type { PumpDevClient } from './pumpdev.js';

export type SellJob = { id: number; idempotencyKey: string; mint: string; walletPublicKey: string; buySignature: string; buyConfirmedAt: number | null; state: string; sellSignature: string | null; nextAttemptAt: number; error: string | null; completedCount: number; plannedCount: number | null; plannedDurationSeconds: number | null; plannedPercent: number | null; firstDueAt: number | null; targetAmountRaw: string | null; tokenDecimals: number | null; cleanupAttempted: 0 | 1; cancelAfterConfirmation: 0 | 1; isLiquidation: 0 | 1 };
export type SellIntent = { walletPublicKey: string; buySignature: string; sellPercent: number };
export type SellStep = { stepIndex: number; amount: string; signature: string; state: string };
export const SELL_JOBS_SCHEMA = "CREATE TABLE IF NOT EXISTS sell_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, idempotency_key TEXT NOT NULL, mint TEXT NOT NULL, wallet_public_key TEXT NOT NULL, buy_signature TEXT NOT NULL, buy_confirmed_at INTEGER, state TEXT NOT NULL DEFAULT 'awaiting_buy', sell_signature TEXT, next_attempt_at INTEGER NOT NULL DEFAULT 0, claimed_at INTEGER NOT NULL DEFAULT 0, error TEXT, UNIQUE(idempotency_key, wallet_public_key))";

export function sellDueAt(job: SellJob, walletDurationSeconds: number, walletCount = 1): number | null {
  if (job.buyConfirmedAt === null) return null;
  if (job.plannedCount === null || job.firstDueAt === null) return job.buyConfirmedAt + walletDurationSeconds / walletCount;
  return job.firstDueAt + job.plannedDurationSeconds! * Math.min(job.completedCount, job.plannedCount - 1) / job.plannedCount;
}

function decimalAmount(raw: bigint, decimals: number): string {
  const divisor = 10n ** BigInt(decimals);
  const whole = raw / divisor;
  const fraction = (raw % divisor).toString().padStart(decimals, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

function stepAmount(job: SellJob): string {
  const target = BigInt(job.targetAmountRaw!);
  const count = BigInt(job.plannedCount!);
  const first = target * 30n / 100n;
  const middle = (target - first) / (count - 1n);
  const raw = job.completedCount === 0 ? first : BigInt(job.completedCount) === count - 1n ? target - first - middle * (count - 2n) : middle;
  if (raw <= 0n) throw new Error('Scheduled sell amount is too small');
  return decimalAmount(raw, job.tokenDecimals!);
}

export function createSellStore(dataDir: string) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, 'deployer.sqlite'));
  fs.chmodSync(path.join(dataDir, 'deployer.sqlite'), 0o600);
  db.pragma('journal_mode = WAL');
  db.exec(SELL_JOBS_SCHEMA);
  const columns = db.pragma('table_info(sell_jobs)') as { name: string }[];
  for (const [name, type] of [['claimed_at', 'INTEGER NOT NULL DEFAULT 0'], ['completed_count', 'INTEGER NOT NULL DEFAULT 0'], ['planned_count', 'INTEGER'], ['planned_duration_seconds', 'INTEGER'], ['planned_percent', 'REAL'], ['first_due_at', 'REAL'], ['target_amount_raw', 'TEXT'], ['token_decimals', 'INTEGER'], ['cleanup_attempted', 'INTEGER NOT NULL DEFAULT 0'], ['cancel_after_confirmation', 'INTEGER NOT NULL DEFAULT 0'], ['is_liquidation', 'INTEGER NOT NULL DEFAULT 0']]) if (!columns.some(column => column.name === name)) db.exec(`ALTER TABLE sell_jobs ADD COLUMN ${name} ${type}`);
  if (!columns.some(column => column.name === 'cancel_after_confirmation')) db.exec("UPDATE sell_jobs SET cancel_after_confirmation = 1 WHERE state = 'submitted'");
  // A submission made by the previous version was one complete sale.
  db.exec("UPDATE sell_jobs SET planned_count = 1, planned_duration_seconds = 0, first_due_at = COALESCE(buy_confirmed_at, 0) WHERE state = 'submitted' AND planned_count IS NULL");
  db.exec('CREATE TABLE IF NOT EXISTS sell_steps (job_id INTEGER NOT NULL, step_index INTEGER NOT NULL, amount TEXT NOT NULL, signature TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(job_id, step_index))');
  const fields = 'id, idempotency_key AS idempotencyKey, mint, wallet_public_key AS walletPublicKey, buy_signature AS buySignature, buy_confirmed_at AS buyConfirmedAt, state, sell_signature AS sellSignature, next_attempt_at AS nextAttemptAt, error, completed_count AS completedCount, planned_count AS plannedCount, planned_duration_seconds AS plannedDurationSeconds, planned_percent AS plannedPercent, first_due_at AS firstDueAt, target_amount_raw AS targetAmountRaw, token_decimals AS tokenDecimals, cleanup_attempted AS cleanupAttempted, cancel_after_confirmation AS cancelAfterConfirmation, is_liquidation AS isLiquidation';
  const get = db.prepare(`SELECT ${fields} FROM sell_jobs WHERE id = ?`);
  return {
    create(key: string, mint: string, intents: SellIntent[]) {
      const insert = db.prepare('INSERT OR IGNORE INTO sell_jobs (idempotency_key, mint, wallet_public_key, buy_signature) VALUES (?, ?, ?, ?)');
      db.transaction(() => { for (const intent of intents) if (intent.sellPercent > 0) insert.run(key, mint, intent.walletPublicKey, intent.buySignature); })();
    },
    get(id: number) { return get.get(id) as SellJob | undefined; },
    list() { return db.prepare(`SELECT ${fields} FROM sell_jobs ORDER BY id DESC`).all() as SellJob[]; },
    steps(id: number) { return db.prepare('SELECT step_index AS stepIndex, amount, signature, state FROM sell_steps WHERE job_id = ? ORDER BY step_index').all(id) as SellStep[]; },
    active() { return db.prepare(`SELECT ${fields} FROM sell_jobs WHERE state IN ('awaiting_buy', 'scheduled', 'building', 'submitted', 'checking_balance', 'cleanup_building', 'verifying_balance', 'liquidation_check') ORDER BY id`).all() as SellJob[]; },
    unresolvedForMint(walletPublicKey: string, mint: string, exceptId: number) { return !!db.prepare("SELECT 1 FROM sell_jobs WHERE wallet_public_key = ? AND mint = ? AND id <> ? AND state IN ('submitted', 'cleanup_building')").get(walletPublicKey, mint, exceptId); },
    confirmedBuy(id: number, timestamp: number) { db.prepare("UPDATE sell_jobs SET state = 'scheduled', buy_confirmed_at = ? WHERE id = ? AND state = 'awaiting_buy'").run(timestamp, id); },
    claim(id: number, plan?: { count: number; durationSeconds: number; percent: number; firstDueAt: number; targetAmountRaw: string; tokenDecimals: number }) {
      return db.prepare("UPDATE sell_jobs SET state = 'building', claimed_at = ?, planned_count = COALESCE(planned_count, ?), planned_duration_seconds = COALESCE(planned_duration_seconds, ?), planned_percent = COALESCE(planned_percent, ?), first_due_at = COALESCE(first_due_at, ?), target_amount_raw = COALESCE(target_amount_raw, ?), token_decimals = COALESCE(token_decimals, ?) WHERE id = ? AND state = 'scheduled'").run(Date.now(), plan?.count ?? null, plan?.durationSeconds ?? null, plan?.percent ?? null, plan?.firstDueAt ?? null, plan?.targetAmountRaw ?? null, plan?.tokenDecimals ?? null, id).changes === 1;
    },
    claimCleanup(id: number) { return db.prepare("UPDATE sell_jobs SET state = 'cleanup_building', cleanup_attempted = 1, claimed_at = ? WHERE id = ? AND state IN ('checking_balance', 'liquidation_check') AND cleanup_attempted = 0 AND cancel_after_confirmation = 0").run(Date.now(), id).changes === 1; },
    retry(id: number, nextAttemptAt: number, error: string) { db.prepare("UPDATE sell_jobs SET state = 'scheduled', next_attempt_at = ?, error = ? WHERE id = ? AND state = 'building'").run(nextAttemptAt, error, id); },
    postpone(id: number, nextAttemptAt: number, error: string) { db.prepare("UPDATE sell_jobs SET next_attempt_at = ?, error = ? WHERE id = ? AND state IN ('scheduled', 'checking_balance', 'liquidation_check', 'verifying_balance')").run(nextAttemptAt, error, id); },
    recoverBuilding() {
      db.prepare("UPDATE sell_jobs SET state = 'scheduled' WHERE state = 'building' AND sell_signature IS NULL AND claimed_at < ?").run(Date.now() - 120000);
      db.prepare("UPDATE sell_jobs SET state = 'needs_review', error = 'Cleanup build interrupted; inspect before retrying' WHERE state = 'cleanup_building' AND claimed_at < ?").run(Date.now() - 120000);
    },
    submitted(id: number, signature: string, amount: string) {
      return db.transaction(() => {
        const job = get.get(id) as SellJob | undefined;
        if (job?.state !== 'building' && job?.state !== 'cleanup_building') return false;
        db.prepare("INSERT INTO sell_steps (job_id, step_index, amount, signature, state) VALUES (?, ?, ?, ?, 'submitted')").run(id, job.completedCount, amount, signature);
        db.prepare("UPDATE sell_jobs SET state = 'submitted', sell_signature = ?, error = NULL WHERE id = ? AND state = ?").run(signature, id, job.state);
        return true;
      })();
    },
    confirmStep(id: number) {
      db.transaction(() => {
        const job = get.get(id) as SellJob | undefined;
        if (job?.state !== 'submitted') return;
        db.prepare("UPDATE sell_steps SET state = 'confirmed' WHERE job_id = ? AND step_index = ? AND state = 'submitted'").run(id, job.completedCount);
        if (job.cleanupAttempted && job.completedCount === job.plannedCount) {
          db.prepare("UPDATE sell_jobs SET state = 'verifying_balance', error = NULL WHERE id = ? AND state = 'submitted'").run(id);
          return;
        }
        const completed = job.completedCount + 1;
        const next = job.cancelAfterConfirmation ? 'cancelled' : completed === job.plannedCount ? 'checking_balance' : 'scheduled';
        db.prepare("UPDATE sell_jobs SET state = ?, completed_count = ?, sell_signature = ?, error = NULL WHERE id = ? AND state = 'submitted'").run(next, completed, next === 'scheduled' ? null : job.sellSignature, id);
      })();
    },
    finish(id: number, state: 'confirmed' | 'failed' | 'cancelled' | 'needs_review', error: string | null = null) {
      db.transaction(() => {
        if (state === 'failed' || state === 'needs_review') db.prepare("UPDATE sell_steps SET state = 'failed' WHERE job_id = ? AND state = 'submitted'").run(id);
        db.prepare('UPDATE sell_jobs SET state = ?, error = ? WHERE id = ?').run(state, error, id);
      })();
    }
  };
}

export type SellStore = ReturnType<typeof createSellStore>;
export type SellRpc = Pick<Connection, 'getTransaction' | 'sendRawTransaction' | 'getParsedTokenAccountsByOwner'>;

export function createSellWorker(config: Config, store: SellStore, wallets: Pick<WalletStore, 'snapshot'>, pumpdev: Pick<PumpDevClient, 'createSell'>, rpc: SellRpc = new Connection(config.RPC_URL, config.CONFIRMATION)) {
  let running = false;
  let cursor = 0;
  let backoffUntil = 0;
  const balance = async (wallet: LaunchWallet, mint: string) => {
    const accounts = await rpc.getParsedTokenAccountsByOwner(new PublicKey(wallet.publicKey), { mint: new PublicKey(mint) }, 'confirmed');
    const positive = accounts.value.map(account => account.account.data.parsed.info.tokenAmount as { amount: string; decimals: number }).filter(token => BigInt(token.amount) > 0n);
    if (positive.length > 1) throw new Error('Multiple token accounts require manual review');
    return positive[0] ? { raw: BigInt(positive[0].amount), decimals: positive[0].decimals } : { raw: 0n, decimals: 0 };
  };
  const submit = async (job: SellJob, wallet: LaunchWallet, amount: string) => {
    const bytes = await pumpdev.createSell({ publicKey: wallet.publicKey, action: 'sell', mint: job.mint, amount, denominatedInSol: 'false', slippage: config.SLIPPAGE, priorityFee: config.PRIORITY_FEE });
    const tx = VersionedTransaction.deserialize(bytes);
    const required = tx.message.staticAccountKeys.slice(0, tx.message.header.numRequiredSignatures).map(key => key.toBase58());
    if (required.length !== 1 || required[0] !== wallet.publicKey || !tx.message.staticAccountKeys.some(key => key.toBase58() === job.mint)) throw new Error('Sell transaction does not match wallet and mint');
    tx.sign([wallet.keypair]);
    const signature = bs58.encode(tx.signatures[0]);
    if (!store.submitted(job.id, signature, amount)) return;
    await rpc.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
  };
  const tick = async () => {
    if (running || Date.now() < backoffUntil) return;
    running = true;
    try {
      store.recoverBuilding();
      const jobs = store.active();
      const current = jobs.find(item => item.id > cursor) ?? jobs[0];
      if (!current) return;
      cursor = current.id;
      try {
        if (current.state === 'submitted') {
          const tx = await rpc.getTransaction(current.sellSignature!, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
          if (tx?.meta?.err === null) store.confirmStep(current.id);
          else if (tx?.meta?.err) store.finish(current.id, current.cleanupAttempted ? 'needs_review' : 'failed', 'Sell transaction failed on chain');
          return;
        }
        const wallet = wallets.snapshot().wallets.find(item => item.publicKey === current.walletPublicKey);
        if (!wallet) { store.finish(current.id, 'cancelled', 'Wallet removed'); return; }
        if (current.state === 'building' || current.state === 'cleanup_building') return;
        if (current.state === 'awaiting_buy') {
          const buy = await rpc.getTransaction(current.buySignature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
          if (buy?.meta?.err) store.finish(current.id, 'cancelled', 'Buy failed on chain');
          else if (buy?.meta?.err === null) store.confirmedBuy(current.id, buy.blockTime ?? Math.floor(Date.now() / 1000));
          return;
        }
        if (current.state === 'verifying_balance') {
          if (Date.now() < current.nextAttemptAt) return;
          const remaining = await balance(wallet, current.mint);
          store.finish(current.id, remaining.raw === 0n ? 'confirmed' : 'needs_review', remaining.raw === 0n ? null : 'Token balance remains after cleanup sell');
          return;
        }
        if (!wallet.sellEnabled && !current.isLiquidation) { store.finish(current.id, 'cancelled', 'Sell rule disabled'); return; }
        if (current.state === 'checking_balance' || current.state === 'liquidation_check') {
          if (Date.now() < current.nextAttemptAt) return;
          if (current.isLiquidation && store.unresolvedForMint(current.walletPublicKey, current.mint, current.id)) return;
          const remaining = await balance(wallet, current.mint);
          if (store.get(current.id)?.state !== current.state) return;
          if (remaining.raw === 0n) { store.finish(current.id, 'confirmed'); return; }
          if (!store.claimCleanup(current.id)) {
            const latest = store.get(current.id);
            if (latest?.state === current.state && latest.cleanupAttempted) store.finish(current.id, 'needs_review', 'Cleanup was already attempted');
            return;
          }
          try { await submit(current, wallet, '100%'); }
          catch (error) {
            if (store.get(current.id)?.state === 'cleanup_building') store.finish(current.id, 'needs_review', error instanceof Error ? error.message : 'Cleanup build failed');
          }
          return;
        }
        const dueAt = sellDueAt(current, wallet.sellHoldSeconds, wallet.sellCount);
        if (current.state !== 'scheduled' || dueAt === null || Date.now() < dueAt * 1000 || Date.now() < current.nextAttemptAt) return;
        let plan: Parameters<SellStore['claim']>[1];
        if (current.plannedCount === null) {
          const starting = await balance(wallet, current.mint);
          if (starting.raw * 30n / 100n === 0n || (starting.raw - starting.raw * 30n / 100n) / BigInt(wallet.sellCount - 1) === 0n) throw new Error('Token balance is too small for the configured sell count');
          plan = { count: wallet.sellCount, durationSeconds: wallet.sellHoldSeconds, percent: 100, firstDueAt: dueAt, targetAmountRaw: starting.raw.toString(), tokenDecimals: starting.decimals };
        }
        if (!store.claim(current.id, plan)) return;
        try {
          const planned = store.get(current.id)!;
          await submit(current, wallet, stepAmount(planned));
        } catch (error) {
          if (store.get(current.id)?.state === 'building') store.retry(current.id, Date.now() + 5000, error instanceof Error ? error.message : 'Sell build failed');
        }
      } catch (error) {
        if (error instanceof Error && error.message.includes('429')) backoffUntil = Date.now() + 30000;
        if (error instanceof Error && error.message.includes('Multiple token accounts') && ['checking_balance', 'liquidation_check', 'verifying_balance'].includes(current.state)) store.finish(current.id, 'needs_review', error.message);
        else if (['scheduled', 'checking_balance', 'liquidation_check', 'verifying_balance'].includes(current.state)) store.postpone(current.id, Date.now() + 5000, error instanceof Error ? error.message : 'Sell check failed');
        console.error('Auto-sell check failed', current.id, error instanceof Error ? error.message : 'Unknown error');
      }
    } finally { running = false; }
  };
  return { tick, start() { store.recoverBuilding(); void tick(); const timer = setInterval(() => { void tick(); }, 1000); return () => clearInterval(timer); } };
}
