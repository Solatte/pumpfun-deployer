import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { Connection, PublicKey, VersionedTransaction } from '@solana/web3.js';
import type { Config } from './config.js';
import type { LaunchWallet, WalletStore } from './wallets.js';
import type { TradeBuilder } from './pump-trades.js';
import { createHeliusSender, type SenderClient } from './helius-sender.js';

export type SellJob = { id: number; idempotencyKey: string; mint: string; walletPublicKey: string; buySignature: string; buyConfirmedAt: number | null; state: string; sellSignature: string | null; signedTransaction: Buffer | null; claimedAt: number; nextAttemptAt: number; error: string | null; completedCount: number; plannedCount: number | null; plannedDurationSeconds: number | null; plannedPercent: number | null; firstDueAt: number | null; targetAmountRaw: string | null; tokenDecimals: number | null; cleanupAttempted: 0 | 1; cancelAfterConfirmation: 0 | 1; isLiquidation: 0 | 1; sellStrategy: 1 | 2 };
export type SellIntent = { walletPublicKey: string; buySignature: string; sellPercent: number };
export type SellStep = { stepIndex: number; amount: string; signature: string; state: string };
export type FinalSellAttempt = { attemptId: number; stepIndex: number; amount: string; signature: string; state: string; error: string | null; createdAt: number };
export const SELL_JOBS_SCHEMA = "CREATE TABLE IF NOT EXISTS sell_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, idempotency_key TEXT NOT NULL, mint TEXT NOT NULL, wallet_public_key TEXT NOT NULL, buy_signature TEXT NOT NULL, buy_confirmed_at INTEGER, state TEXT NOT NULL DEFAULT 'awaiting_buy', sell_signature TEXT, next_attempt_at INTEGER NOT NULL DEFAULT 0, claimed_at INTEGER NOT NULL DEFAULT 0, error TEXT, sell_strategy INTEGER NOT NULL DEFAULT 1, UNIQUE(idempotency_key, wallet_public_key))";

export function sellDueAt(job: SellJob, walletStartDelaySeconds: number, walletDurationSeconds: number, walletCount = 1): number | null {
  if (job.buyConfirmedAt === null) return null;
  if (job.plannedCount === null || job.firstDueAt === null) return job.buyConfirmedAt + walletStartDelaySeconds + (job.sellStrategy === 2 && walletCount === 1 ? walletDurationSeconds : 0);
  return job.firstDueAt + job.plannedDurationSeconds! * Math.min(job.completedCount, job.plannedCount - 1) / job.plannedCount;
}

export function stepAmountRaw(job: SellJob): bigint {
  const target = BigInt(job.targetAmountRaw!);
  const count = BigInt(job.plannedCount!);
  if (job.sellStrategy === 2) {
    return target / count;
  }
  const first = target * 30n / 100n;
  const middle = (target - first) / (count - 1n);
  const raw = job.completedCount === 0 ? first : BigInt(job.completedCount) === count - 1n ? target - first - middle * (count - 2n) : middle;
  if (raw <= 0n) throw new Error('Scheduled sell amount is too small');
  return raw;
}

function decimalAmount(raw: bigint, decimals: number): string {
  const divisor = 10n ** BigInt(decimals);
  const fraction = (raw % divisor).toString().padStart(decimals, '0').replace(/0+$/, '');
  return fraction ? `${raw / divisor}.${fraction}` : (raw / divisor).toString();
}

export class SellValidationError extends Error {}

type TokenBalance = { mint: string; owner?: string; uiTokenAmount: { amount: string } };
export type SellSimulation = { simulate(signed: Uint8Array): Promise<{ err: unknown; preTokenBalances?: TokenBalance[] | null; postTokenBalances?: TokenBalance[] | null }> };

export function createSellSimulator(config: Config, fetchImpl: typeof fetch = fetch): SellSimulation {
  return {
    async simulate(signed) {
      let response: Response;
      try {
        response = await fetchImpl(config.RPC_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'simulateTransaction', params: [Buffer.from(signed).toString('base64'), { encoding: 'base64', commitment: 'confirmed', sigVerify: false, replaceRecentBlockhash: false }] })
        });
      } catch { throw new SellValidationError('Sell simulation RPC unavailable'); }
      const payload = await response.json().catch(() => ({})) as { result?: { value?: { err: unknown; preTokenBalances?: TokenBalance[] | null; postTokenBalances?: TokenBalance[] | null } }; error?: unknown };
      if (!response.ok || payload.error || !payload.result?.value) throw new SellValidationError('Sell simulation RPC unavailable');
      return payload.result.value;
    }
  };
}

export function verifySimulatedDebit(pre: TokenBalance[] | null | undefined, post: TokenBalance[] | null | undefined,
  mint: string, owner: string, expectedRaw: bigint, allowClosedAccount = false): void {
  const matching = (items: TokenBalance[] | null | undefined) => items?.filter(item => item.mint === mint && item.owner === owner);
  const before = matching(pre);
  const after = matching(post);
  if (before?.length !== 1 || !after || after.length > 1 || (after.length === 0 && !allowClosedAccount)) {
    throw new SellValidationError(`Planned ${expectedRaw} raw tokens; simulated wallet token balances unavailable`);
  }
  const beforeRaw = BigInt(before[0].uiTokenAmount.amount);
  const afterRaw = after.length === 0 ? 0n : BigInt(after[0].uiTokenAmount.amount);
  const observed = beforeRaw - afterRaw;
  if (observed !== expectedRaw) throw new SellValidationError(`Planned ${expectedRaw} raw tokens; simulated ${observed} raw tokens`);
}

export function createSellStore(dataDir: string) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, 'deployer.sqlite'));
  fs.chmodSync(path.join(dataDir, 'deployer.sqlite'), 0o600);
  db.pragma('journal_mode = WAL');
  db.exec(SELL_JOBS_SCHEMA);
  const columns = db.pragma('table_info(sell_jobs)') as { name: string }[];
  for (const [name, type] of [['claimed_at', 'INTEGER NOT NULL DEFAULT 0'], ['signed_transaction', 'BLOB'], ['completed_count', 'INTEGER NOT NULL DEFAULT 0'], ['planned_count', 'INTEGER'], ['planned_duration_seconds', 'INTEGER'], ['planned_percent', 'REAL'], ['first_due_at', 'REAL'], ['target_amount_raw', 'TEXT'], ['token_decimals', 'INTEGER'], ['cleanup_attempted', 'INTEGER NOT NULL DEFAULT 0'], ['cancel_after_confirmation', 'INTEGER NOT NULL DEFAULT 0'], ['is_liquidation', 'INTEGER NOT NULL DEFAULT 0'], ['sell_strategy', 'INTEGER NOT NULL DEFAULT 1']]) if (!columns.some(column => column.name === name)) db.exec(`ALTER TABLE sell_jobs ADD COLUMN ${name} ${type}`);
  if (!columns.some(column => column.name === 'cancel_after_confirmation')) db.exec("UPDATE sell_jobs SET cancel_after_confirmation = 1 WHERE state = 'submitted'");
  // A submission made by the previous version was one complete sale.
  db.exec("UPDATE sell_jobs SET planned_count = 1, planned_duration_seconds = 0, first_due_at = COALESCE(buy_confirmed_at, 0) WHERE state = 'submitted' AND planned_count IS NULL");
  db.exec('CREATE TABLE IF NOT EXISTS sell_steps (job_id INTEGER NOT NULL, step_index INTEGER NOT NULL, amount TEXT NOT NULL, signature TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(job_id, step_index))');
  db.exec('CREATE TABLE IF NOT EXISTS sell_final_attempts (attempt_id INTEGER PRIMARY KEY AUTOINCREMENT, job_id INTEGER NOT NULL, step_index INTEGER NOT NULL, amount TEXT NOT NULL, signature TEXT NOT NULL, state TEXT NOT NULL, error TEXT, created_at INTEGER NOT NULL, UNIQUE(job_id, signature))');
  db.exec('CREATE TABLE IF NOT EXISTS sell_interval_attempts (attempt_id INTEGER PRIMARY KEY AUTOINCREMENT, job_id INTEGER NOT NULL, step_index INTEGER NOT NULL, amount TEXT NOT NULL, signature TEXT NOT NULL, signed_transaction BLOB NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(job_id, signature))');
  const fields = 'id, idempotency_key AS idempotencyKey, mint, wallet_public_key AS walletPublicKey, buy_signature AS buySignature, buy_confirmed_at AS buyConfirmedAt, state, sell_signature AS sellSignature, signed_transaction AS signedTransaction, claimed_at AS claimedAt, next_attempt_at AS nextAttemptAt, error, completed_count AS completedCount, planned_count AS plannedCount, planned_duration_seconds AS plannedDurationSeconds, planned_percent AS plannedPercent, first_due_at AS firstDueAt, target_amount_raw AS targetAmountRaw, token_decimals AS tokenDecimals, cleanup_attempted AS cleanupAttempted, cancel_after_confirmation AS cancelAfterConfirmation, is_liquidation AS isLiquidation, sell_strategy AS sellStrategy';
  const get = db.prepare(`SELECT ${fields} FROM sell_jobs WHERE id = ?`);
  return {
    create(key: string, mint: string, intents: SellIntent[]) {
      const insert = db.prepare('INSERT OR IGNORE INTO sell_jobs (idempotency_key, mint, wallet_public_key, buy_signature, sell_strategy) VALUES (?, ?, ?, ?, 2)');
      db.transaction(() => { for (const intent of intents) if (intent.sellPercent > 0) insert.run(key, mint, intent.walletPublicKey, intent.buySignature); })();
    },
    get(id: number) { return get.get(id) as SellJob | undefined; },
    list() { return db.prepare(`SELECT ${fields} FROM sell_jobs ORDER BY id DESC`).all() as SellJob[]; },
    steps(id: number) { return db.prepare('SELECT step_index AS stepIndex, amount, signature, state FROM sell_steps WHERE job_id = ? ORDER BY step_index').all(id) as SellStep[]; },
    finalAttempts(id: number) { return db.prepare('SELECT attempt_id AS attemptId, step_index AS stepIndex, amount, signature, state, error, created_at AS createdAt FROM sell_final_attempts WHERE job_id = ? ORDER BY attempt_id').all(id) as FinalSellAttempt[]; },
    intervalAttempts(id: number) { return db.prepare('SELECT attempt_id AS attemptId, step_index AS stepIndex, amount, signature, state, created_at AS createdAt FROM sell_interval_attempts WHERE job_id = ? ORDER BY attempt_id').all(id) as Omit<FinalSellAttempt, 'error'>[]; },
    active() { return db.prepare(`SELECT ${fields} FROM sell_jobs WHERE state IN ('awaiting_buy', 'scheduled', 'building', 'submitted', 'checking_balance', 'cleanup_building', 'verifying_balance', 'liquidation_check') ORDER BY id`).all() as SellJob[]; },
    unresolvedForMint(walletPublicKey: string, mint: string, exceptId: number) { return !!db.prepare("SELECT 1 FROM sell_jobs WHERE wallet_public_key = ? AND mint = ? AND id <> ? AND state IN ('submitted', 'cleanup_building')").get(walletPublicKey, mint, exceptId); },
    confirmedBuy(id: number, timestamp: number) { db.prepare("UPDATE sell_jobs SET state = 'scheduled', buy_confirmed_at = ? WHERE id = ? AND state = 'awaiting_buy'").run(timestamp, id); },
    finishEmptyScheduled(id: number) { db.prepare("UPDATE sell_jobs SET state = 'confirmed', error = NULL WHERE id = ? AND state = 'scheduled' AND sell_signature IS NULL").run(id); },
    finishEmptyFinal(id: number, state: string) { db.prepare("UPDATE sell_jobs SET state = 'confirmed', error = NULL WHERE id = ? AND state = ? AND cleanup_attempted = 0").run(id, state); },
    claim(id: number, plan?: { count: number; durationSeconds: number; percent: number; firstDueAt: number; targetAmountRaw: string; tokenDecimals: number }) {
      return db.prepare("UPDATE sell_jobs SET state = 'building', claimed_at = ?, planned_count = COALESCE(planned_count, ?), planned_duration_seconds = COALESCE(planned_duration_seconds, ?), planned_percent = COALESCE(planned_percent, ?), first_due_at = COALESCE(first_due_at, ?), target_amount_raw = COALESCE(target_amount_raw, ?), token_decimals = COALESCE(token_decimals, ?) WHERE id = ? AND state = 'scheduled'").run(Date.now(), plan?.count ?? null, plan?.durationSeconds ?? null, plan?.percent ?? null, plan?.firstDueAt ?? null, plan?.targetAmountRaw ?? null, plan?.tokenDecimals ?? null, id).changes === 1;
    },
    startSingleFinal(id: number, dueAt: number, durationSeconds: number) {
      return db.prepare("UPDATE sell_jobs SET state = 'checking_balance', planned_count = 1, planned_duration_seconds = ?, planned_percent = 100, first_due_at = ?, next_attempt_at = 0, error = NULL WHERE id = ? AND state = 'scheduled' AND planned_count IS NULL AND sell_strategy = 2").run(durationSeconds, dueAt, id).changes === 1;
    },
    claimCleanup(id: number) { return db.prepare("UPDATE sell_jobs SET state = 'cleanup_building', cleanup_attempted = 1, sell_signature = NULL, signed_transaction = NULL, claimed_at = ? WHERE id = ? AND state IN ('checking_balance', 'liquidation_check') AND cleanup_attempted = 0 AND cancel_after_confirmation = 0").run(Date.now(), id).changes === 1; },
    retry(id: number, nextAttemptAt: number, error: string) { db.prepare("UPDATE sell_jobs SET state = 'scheduled', next_attempt_at = ?, error = ? WHERE id = ? AND state = 'building'").run(nextAttemptAt, error, id); },
    retryFinalBuild(id: number, nextAttemptAt: number, error: string) { db.prepare("UPDATE sell_jobs SET state = CASE WHEN is_liquidation = 1 THEN 'liquidation_check' ELSE 'checking_balance' END, cleanup_attempted = 0, next_attempt_at = ?, error = ?, signed_transaction = NULL, sell_signature = NULL WHERE id = ? AND state = 'cleanup_building' AND sell_signature IS NULL").run(nextAttemptAt, error, id); },
    postpone(id: number, nextAttemptAt: number, error: string) { db.prepare("UPDATE sell_jobs SET next_attempt_at = ?, error = ? WHERE id = ? AND state IN ('scheduled', 'checking_balance', 'liquidation_check', 'verifying_balance')").run(nextAttemptAt, error, id); },
    recoverBuilding() {
      db.prepare("UPDATE sell_jobs SET state = 'scheduled' WHERE state = 'building' AND sell_signature IS NULL AND claimed_at < ?").run(Date.now() - 120000);
      db.prepare("UPDATE sell_jobs SET state = CASE WHEN is_liquidation = 1 THEN 'liquidation_check' ELSE 'checking_balance' END, cleanup_attempted = 0, next_attempt_at = ?, error = 'Final sell build interrupted; rebuilding from current balance' WHERE state = 'cleanup_building' AND sell_signature IS NULL AND claimed_at < ?").run(Date.now() + 5000, Date.now() - 120000);
    },
    submitted(id: number, signature: string, amount: string, signed?: Uint8Array) {
      return db.transaction(() => {
        const job = get.get(id) as SellJob | undefined;
        if (job?.state !== 'building' && job?.state !== 'cleanup_building') return false;
        if (job.state === 'cleanup_building') db.prepare("INSERT INTO sell_final_attempts (job_id, step_index, amount, signature, state, created_at) VALUES (?, ?, ?, ?, 'submitted', ?)").run(id, job.completedCount, amount, signature, Date.now());
        else db.prepare("INSERT INTO sell_steps (job_id, step_index, amount, signature, state) VALUES (?, ?, ?, ?, 'submitted')").run(id, job.completedCount, amount, signature);
        db.prepare("UPDATE sell_jobs SET state = 'submitted', sell_signature = ?, signed_transaction = ?, next_attempt_at = ?, error = NULL WHERE id = ? AND state = ?").run(signature, signed ? Buffer.from(signed) : null, Date.now() + 10000, id, job.state);
        return true;
      })();
    },
    postponeRebroadcast(id: number) { db.prepare("UPDATE sell_jobs SET next_attempt_at = ? WHERE id = ? AND state = 'submitted'").run(Date.now() + 10000, id); },
    retryExpiredInterval(id: number, signature: string) {
      return db.transaction(() => {
        const job = get.get(id) as SellJob | undefined;
        if (job?.state !== 'submitted' || job.sellStrategy !== 2 || job.cleanupAttempted || job.cancelAfterConfirmation || job.sellSignature !== signature || !job.signedTransaction) return false;
        const step = db.prepare("SELECT amount, state FROM sell_steps WHERE job_id = ? AND step_index = ? AND signature = ?").get(id, job.completedCount, signature) as { amount: string; state: string } | undefined;
        if (step?.state !== 'submitted') return false;
        db.prepare("INSERT INTO sell_interval_attempts (job_id, step_index, amount, signature, signed_transaction, state, created_at) VALUES (?, ?, ?, ?, ?, 'expired', ?)").run(id, job.completedCount, step.amount, signature, job.signedTransaction, Date.now());
        db.prepare('DELETE FROM sell_steps WHERE job_id = ? AND step_index = ? AND signature = ?').run(id, job.completedCount, signature);
        db.prepare("UPDATE sell_jobs SET state = 'scheduled', sell_signature = NULL, signed_transaction = NULL, claimed_at = 0, next_attempt_at = ?, error = 'Expired sell signature absent on RPC; retrying unchanged balance' WHERE id = ? AND state = 'submitted'").run(Date.now() + 5000, id);
        return true;
      })();
    },
    confirmStep(id: number) {
      db.transaction(() => {
        const job = get.get(id) as SellJob | undefined;
        if (job?.state !== 'submitted') return;
        if (job.cleanupAttempted) {
          const updated = db.prepare("UPDATE sell_final_attempts SET state = 'confirmed' WHERE job_id = ? AND signature = ? AND state = 'submitted'").run(id, job.sellSignature);
          if (updated.changes === 0) db.prepare("UPDATE sell_steps SET state = 'confirmed' WHERE job_id = ? AND signature = ? AND state = 'submitted'").run(id, job.sellSignature);
          db.prepare("UPDATE sell_jobs SET state = 'verifying_balance', cleanup_attempted = 0, signed_transaction = NULL, next_attempt_at = 0, error = NULL WHERE id = ? AND state = 'submitted'").run(id);
          return;
        }
        db.prepare("UPDATE sell_steps SET state = 'confirmed' WHERE job_id = ? AND step_index = ? AND state = 'submitted'").run(id, job.completedCount);
        const completed = job.completedCount + 1;
        const next = job.cancelAfterConfirmation ? 'cancelled' : completed >= job.plannedCount! - (job.sellStrategy === 2 ? 1 : 0) ? 'checking_balance' : 'scheduled';
        db.prepare("UPDATE sell_jobs SET state = ?, completed_count = ?, sell_signature = NULL, signed_transaction = NULL, next_attempt_at = 0, error = NULL WHERE id = ? AND state = 'submitted'").run(next, completed, id);
      })();
    },
    failSubmitted(id: number, signature: string, reason: string, uncertain = false) {
      db.transaction(() => {
        const job = get.get(id) as SellJob | undefined;
        if (job?.state !== 'submitted' || job.sellSignature !== signature) return;
        if (job.cleanupAttempted) {
          const updated = db.prepare("UPDATE sell_final_attempts SET state = ?, error = ? WHERE job_id = ? AND signature = ? AND state = 'submitted'").run(uncertain ? 'unresolved' : 'failed', reason, id, signature);
          if (updated.changes === 0) db.prepare("UPDATE sell_steps SET state = ? WHERE job_id = ? AND signature = ? AND state = 'submitted'").run(uncertain ? 'unresolved' : 'failed', id, signature);
          db.prepare("UPDATE sell_jobs SET state = CASE WHEN is_liquidation = 1 THEN 'liquidation_check' ELSE 'checking_balance' END, cleanup_attempted = 0, sell_signature = NULL, signed_transaction = NULL, next_attempt_at = ?, error = ? WHERE id = ? AND state = 'submitted'").run(Date.now() + 5000, reason, id);
          return;
        }
        if (!uncertain) db.prepare("UPDATE sell_steps SET state = 'failed' WHERE job_id = ? AND step_index = ? AND state = 'submitted'").run(id, job.completedCount);
        if (uncertain || job.sellStrategy === 1) {
          db.prepare("UPDATE sell_jobs SET state = ?, error = ? WHERE id = ? AND state = 'submitted'").run(uncertain ? 'needs_review' : 'failed', reason, id);
          return;
        }
        const completed = job.completedCount + 1;
        const next = job.cancelAfterConfirmation ? 'cancelled' : completed >= job.plannedCount! - 1 ? 'checking_balance' : 'scheduled';
        db.prepare("UPDATE sell_jobs SET state = ?, completed_count = ?, sell_signature = NULL, signed_transaction = NULL, next_attempt_at = 0, error = ? WHERE id = ? AND state = 'submitted'").run(next, completed, reason, id);
      })();
    },
    skipInterval(id: number, amount: string, reason: string) {
      db.transaction(() => {
        const job = get.get(id) as SellJob | undefined;
        if (job?.state !== 'building' || job.sellStrategy !== 2 || job.sellSignature !== null) return;
        db.prepare("INSERT INTO sell_steps (job_id, step_index, amount, signature, state) VALUES (?, ?, ?, '', 'skipped')").run(id, job.completedCount, amount);
        const completed = job.completedCount + 1;
        db.prepare("UPDATE sell_jobs SET state = ?, completed_count = ?, next_attempt_at = 0, error = ? WHERE id = ? AND state = 'building'").run(completed >= job.plannedCount! - 1 ? 'checking_balance' : 'scheduled', completed, reason, id);
      })();
    },
    retryBalanceCheck(id: number, nextAttemptAt: number, error: string) { db.prepare("UPDATE sell_jobs SET state = CASE WHEN is_liquidation = 1 THEN 'liquidation_check' ELSE 'checking_balance' END, sell_signature = NULL, next_attempt_at = ?, error = ? WHERE id = ? AND state = 'verifying_balance'").run(nextAttemptAt, error, id); },
    finish(id: number, state: 'confirmed' | 'failed' | 'cancelled' | 'needs_review', error: string | null = null) {
      db.transaction(() => {
        if (state === 'failed') db.prepare("UPDATE sell_steps SET state = 'failed' WHERE job_id = ? AND state = 'submitted'").run(id);
        db.prepare('UPDATE sell_jobs SET state = ?, error = ? WHERE id = ?').run(state, error, id);
      })();
    }
  };
}

export type SellStore = ReturnType<typeof createSellStore>;
export type SellRpc = Pick<Connection, 'getTransaction' | 'getSignatureStatuses' | 'isBlockhashValid' | 'getParsedTokenAccountsByOwner'>;

export function createSellWorker(config: Config, store: SellStore, wallets: Pick<WalletStore, 'snapshot'>, trades: Pick<TradeBuilder, 'buildSell'>, rpc: SellRpc = new Connection(config.RPC_URL, config.CONFIRMATION), sender: SenderClient = createHeliusSender(config), simulator: SellSimulation = createSellSimulator(config)) {
  let running = false;
  let cursor = 0;
  let backoffUntil = 0;
  const balance = async (wallet: LaunchWallet, mint: string) => {
    const accounts = await rpc.getParsedTokenAccountsByOwner(new PublicKey(wallet.publicKey), { mint: new PublicKey(mint) }, 'confirmed');
    const positive = accounts.value.map(account => account.account.data.parsed.info.tokenAmount as { amount: string; decimals: number }).filter(token => BigInt(token.amount) > 0n);
    if (positive.length > 1) throw new Error('Multiple token accounts require manual review');
    return positive[0] ? { raw: BigInt(positive[0].amount), decimals: positive[0].decimals } : { raw: 0n, decimals: 0 };
  };
  const submit = async (job: SellJob, wallet: LaunchWallet, amount: string | number, expectedRaw: bigint, simulate: boolean) => {
    const bytes = await trades.buildSell({ publicKey: wallet.publicKey, mint: job.mint, amountRaw: expectedRaw });
    const tx = VersionedTransaction.deserialize(bytes);
    const required = tx.message.staticAccountKeys.slice(0, tx.message.header.numRequiredSignatures).map(key => key.toBase58());
    if (required.length !== 1 || required[0] !== wallet.publicKey || !tx.message.staticAccountKeys.some(key => key.toBase58() === job.mint)) throw new Error('Sell transaction does not match wallet and mint');
    const { signed, signature } = await sender.prepare(tx, [wallet.keypair], wallets.snapshot().jitoTipSol);
    if (simulate) {
      const balances = await simulator.simulate(signed);
      if (balances.err) throw new SellValidationError(`Planned ${expectedRaw} raw tokens; simulation failed`);
      try {
        verifySimulatedDebit(balances.preTokenBalances, balances.postTokenBalances, job.mint, wallet.publicKey, expectedRaw, true);
      } catch (error) {
        if (error instanceof SellValidationError) throw error;
        throw new SellValidationError(`Planned ${expectedRaw} raw tokens; simulated balances invalid`);
      }
    }
    const recordedAmount = amount === '100%' ? amount : decimalAmount(expectedRaw, store.get(job.id)!.tokenDecimals!);
    if (!store.submitted(job.id, signature, recordedAmount, signed)) return;
    await sender.send(signed, signature);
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
          const tx = await rpc.getTransaction(current.sellSignature!, { commitment: 'confirmed', maxSupportedTransactionVersion: 1 });
          if (tx?.meta?.err === null) store.confirmStep(current.id);
          else if (tx?.meta?.err) store.failSubmitted(current.id, current.sellSignature!, 'Sell transaction failed on chain');
          else if (Date.now() >= current.nextAttemptAt && current.signedTransaction) {
            const status = (await rpc.getSignatureStatuses([current.sellSignature!], { searchTransactionHistory: true })).value[0];
            if (status?.err) { store.failSubmitted(current.id, current.sellSignature!, 'Sell transaction failed on chain'); return; }
            if (status?.confirmationStatus === 'confirmed' || status?.confirmationStatus === 'finalized') { store.confirmStep(current.id); return; }
            const blockhash = VersionedTransaction.deserialize(current.signedTransaction).message.recentBlockhash;
            if (!(await rpc.isBlockhashValid(blockhash, { commitment: 'confirmed' })).value) {
              if (!status && current.sellStrategy === 2 && !current.cleanupAttempted && !current.cancelAfterConfirmation && current.plannedCount && current.targetAmountRaw) {
                const wallet = wallets.snapshot().wallets.find(item => item.publicKey === current.walletPublicKey);
                if (wallet) {
                  const remaining = await balance(wallet, current.mint);
                  const confirmedSteps = store.steps(current.id).filter(step => step.state === 'confirmed').length;
                  const target = BigInt(current.targetAmountRaw);
                  const expected = target - BigInt(confirmedSteps) * (target / BigInt(current.plannedCount));
                  if (remaining.raw === expected && store.retryExpiredInterval(current.id, current.sellSignature!)) return;
                }
              }
              store.failSubmitted(current.id, current.sellSignature!, 'Sell blockhash expired without confirmed status', true);
              return;
            }
            if (status) return;
            store.postponeRebroadcast(current.id);
            try { await sender.send(current.signedTransaction, current.sellSignature!); }
            catch { /* Preserve the signed transaction for the next check. */ }
          } else if (!current.signedTransaction && current.claimedAt > 0 && Date.now() - current.claimedAt > 240000) {
            if (current.cleanupAttempted) store.failSubmitted(current.id, current.sellSignature!, 'Legacy sell has no signed bytes or signature status', true);
            else store.finish(current.id, 'needs_review', 'Legacy sell has no signed bytes or signature status; reconcile manually');
          }
          return;
        }
        const wallet = wallets.snapshot().wallets.find(item => item.publicKey === current.walletPublicKey);
        if (!wallet) { store.finish(current.id, 'cancelled', 'Wallet removed'); return; }
        if (current.state === 'building' || current.state === 'cleanup_building') return;
        if (current.state === 'awaiting_buy') {
          const buy = await rpc.getTransaction(current.buySignature, { commitment: 'confirmed', maxSupportedTransactionVersion: 1 });
          if (buy?.meta?.err) store.finish(current.id, 'cancelled', 'Buy failed on chain');
          else if (buy?.meta?.err === null) store.confirmedBuy(current.id, buy.blockTime ?? Math.floor(Date.now() / 1000));
          return;
        }
        if (current.state === 'verifying_balance') {
          if (Date.now() < current.nextAttemptAt) return;
          const remaining = await balance(wallet, current.mint);
          if (remaining.raw === 0n) store.finishEmptyFinal(current.id, 'verifying_balance');
          else store.retryBalanceCheck(current.id, Date.now(), 'Token balance remains after final sell');
          return;
        }
        if (!wallet.sellEnabled && !current.isLiquidation) { store.finish(current.id, 'cancelled', 'Sell rule disabled'); return; }
        if (current.state === 'checking_balance' || current.state === 'liquidation_check') {
          if (Date.now() < current.nextAttemptAt) return;
          if (current.sellStrategy === 2 && !current.isLiquidation && current.completedCount === current.plannedCount! - 1) {
            const finalDueAt = sellDueAt(current, wallet.sellStartDelaySeconds, wallet.sellDurationSeconds, wallet.sellCount);
            if (finalDueAt !== null && Date.now() < finalDueAt * 1000) return;
          }
          if (current.isLiquidation && store.unresolvedForMint(current.walletPublicKey, current.mint, current.id)) return;
          const remaining = await balance(wallet, current.mint);
          if (store.get(current.id)?.state !== current.state) return;
          if (remaining.raw === 0n) { store.finishEmptyFinal(current.id, current.state); return; }
          if (!store.claimCleanup(current.id)) return;
          try { await submit(current, wallet, '100%', remaining.raw, true); }
          catch (error) {
            if (store.get(current.id)?.state === 'cleanup_building') store.retryFinalBuild(current.id, Date.now() + 5000, error instanceof Error ? error.message : 'Final sell build or simulation failed');
          }
          return;
        }
        const dueAt = sellDueAt(current, wallet.sellStartDelaySeconds, wallet.sellDurationSeconds, wallet.sellCount);
        if (current.state !== 'scheduled' || dueAt === null || Date.now() < dueAt * 1000 || Date.now() < current.nextAttemptAt) return;
        if (current.sellStrategy === 2 && current.plannedCount === null && wallet.sellCount === 1) {
          store.startSingleFinal(current.id, dueAt, wallet.sellDurationSeconds);
          return;
        }
        let plan: Parameters<SellStore['claim']>[1];
        if (current.plannedCount === null) {
          const starting = await balance(wallet, current.mint);
          if (starting.raw === 0n) { store.finishEmptyScheduled(current.id); return; }
          if (current.sellStrategy === 1 && (starting.raw * 30n / 100n === 0n || (starting.raw - starting.raw * 30n / 100n) / BigInt(wallet.sellCount - 1) === 0n)) throw new Error('Token balance is too small for the configured sell count');
          plan = { count: wallet.sellCount, durationSeconds: wallet.sellDurationSeconds, percent: 100, firstDueAt: dueAt, targetAmountRaw: starting.raw.toString(), tokenDecimals: starting.decimals };
        }
        if (!store.claim(current.id, plan)) return;
        try {
          const planned = store.get(current.id)!;
          const raw = stepAmountRaw(planned);
          if (raw === 0n) { store.skipInterval(current.id, '0', 'Starting balance is smaller than the sell count'); return; }
          await submit(current, wallet, raw.toString(), raw, current.sellStrategy === 1);
        } catch (error) {
          if (store.get(current.id)?.state === 'building') {
            if (current.sellStrategy === 2) {
              const planned = store.get(current.id)!;
              const message = error instanceof Error ? error.message : 'Sell build failed';
              if (/fetch failed|network|transport|timeout|timed out|\b429\b|\b5\d\d\b/i.test(message)) store.retry(current.id, Date.now() + 5000, message);
              else store.skipInterval(current.id, decimalAmount(stepAmountRaw(planned), planned.tokenDecimals!), message);
            } else if (error instanceof SellValidationError) store.finish(current.id, 'needs_review', error.message);
            else store.retry(current.id, Date.now() + 5000, error instanceof Error ? error.message : 'Sell build failed');
          }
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
