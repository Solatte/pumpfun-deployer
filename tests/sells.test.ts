import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction, type Connection } from '@solana/web3.js';
import bs58 from 'bs58';
import Database from 'better-sqlite3';
import { createSellStore, createSellWorker as createRealSellWorker, SELL_JOBS_SCHEMA, stepAmountRaw, pumpDevRawAmount, verifySimulatedDebit, createSellSimulator, sellDueAt } from '../src/sells.js';
import type { SenderClient } from '../src/helius-sender.js';
import { createWalletStore } from '../src/wallets.js';
import { testConfig } from './test-helpers.js';

function createSellWorker(...args: Parameters<typeof createRealSellWorker>) {
  const rpc = args[4] as Connection;
  const store = args[1];
  let lastBalanceRaw = '0';
  const simulatedRpc = {
    ...rpc,
    getParsedTokenAccountsByOwner: async (...params: Parameters<Connection['getParsedTokenAccountsByOwner']>) => {
      const result = await rpc.getParsedTokenAccountsByOwner(...params);
      lastBalanceRaw = result.value[0]?.account.data.parsed.info.tokenAmount.amount ?? '0';
      return result;
    },
  } as Connection;
  const simulator = {
    simulate: vi.fn(async () => {
      const job = store.active().find(item => item.state === 'building' || item.state === 'cleanup_building')!;
      const raw = job.state === 'cleanup_building' ? BigInt(lastBalanceRaw) : stepAmountRaw(job);
      const pre = job.state === 'cleanup_building' ? raw : raw + 100n;
      const entry = (amount: bigint) => ({ mint: job.mint, owner: job.walletPublicKey, uiTokenAmount: { amount: amount.toString() } });
      return { err: null, preTokenBalances: [entry(pre)], postTokenBalances: [entry(pre - raw)] };
    })
  };
  const sender: SenderClient = {
    async prepare(tx, signers) { tx.sign(signers); return { signed: tx.serialize(), signature: bs58.encode(tx.signatures[0]) }; },
    async send(signed) { await rpc.sendRawTransaction(signed); }
  };
  return createRealSellWorker(args[0], store, args[2], args[3], simulatedRpc, sender, simulator);
}

describe('durable auto-sells', () => {
  it('holds 300 seconds then keeps ten sales 30 seconds apart across setting changes and restart', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-sell-hold-'));
    try {
      const config = testConfig({ DATA_DIR: dir });
      const wallets = createWalletStore(config);
      const wallet = Keypair.generate();
      wallets.add(bs58.encode(wallet.secretKey), 0.1);
      wallets.setSell(1, 300, 10);
      wallets.setSellHold(1, 300);
      const store = createSellStore(dir);
      store.create('hold', Keypair.generate().publicKey.toBase58(), [{ walletPublicKey: wallet.publicKey.toBase58(), buySignature: 'buy', sellPercent: 100 }]);
      const id = store.list()[0].id;
      store.confirmedBuy(id, 1000);
      expect(sellDueAt(store.get(id)!, 300, 300, 10)).toBe(1300);
      expect(store.claim(id, { count: 10, durationSeconds: 300, percent: 100, firstDueAt: 1300, targetAmountRaw: '1000000', tokenDecimals: 6 })).toBe(true);
      wallets.setSellHold(1, 900);
      wallets.setSell(1, 600, 10);
      store.submitted(id, 'step-0', '0.3');
      store.confirmStep(id);
      const restarted = createSellStore(dir);
      expect(sellDueAt(restarted.get(id)!, 900, 600, 10)).toBe(1330);
      for (let i = 1; i < 9; i++) {
        expect(restarted.claim(id)).toBe(true);
        restarted.submitted(id, `step-${i}`, '0.1');
        restarted.confirmStep(id);
      }
      expect(sellDueAt(restarted.get(id)!, 900, 600, 10)).toBe(1570);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('uses integer raw units for PumpDev and rejects a millionfold debit', () => {
    const raw = 5173204329288n;
    expect(pumpDevRawAmount(raw)).toBe(5173204329288);
    expect(pumpDevRawAmount(45195128939827n)).toBe(45195128939827);
    const mint = Keypair.generate().publicKey.toBase58();
    const owner = Keypair.generate().publicKey.toBase58();
    const entry = (amount: string) => ({ mint, owner, uiTokenAmount: { amount } });
    expect(() => verifySimulatedDebit([entry('17244014430960')], [entry('12070810101672')], mint, owner, raw)).not.toThrow();
    expect(() => verifySimulatedDebit([entry('17244014430960')], [entry('17244009257756')], mint, owner, raw)).toThrow('simulated 5173204 raw tokens');
    expect(() => verifySimulatedDebit([], [], mint, owner, raw)).toThrow('balances unavailable');
    expect(() => verifySimulatedDebit([entry('10')], [], mint, owner, 10n, true)).not.toThrow();
    expect(() => verifySimulatedDebit([entry('10')], [], mint, owner, 10n)).toThrow('balances unavailable');
    expect(() => pumpDevRawAmount(BigInt(Number.MAX_SAFE_INTEGER) + 1n)).toThrow('cannot be represented safely');
  });

  it('reads raw simulation balances from JSON-RPC and sends no transaction during simulation', async () => {
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { method: string; params: [string, Record<string, unknown>] };
      expect(body.method).toBe('simulateTransaction');
      expect(body.params[1]).toMatchObject({ encoding: 'base64', sigVerify: false, replaceRecentBlockhash: false });
      return { ok: true, json: async () => ({ result: { value: { err: null, preTokenBalances: [{ mint: 'mint' }], postTokenBalances: [] } } }) } as Response;
    });
    const simulated = await createSellSimulator(testConfig(), fetchImpl as typeof fetch).simulate(new Uint8Array([1, 2]));
    expect(simulated.preTokenBalances?.[0].mint).toBe('mint');
    expect(fetchImpl).toHaveBeenCalledOnce();
    await expect(createSellSimulator(testConfig(), vi.fn(async () => { throw new Error('secret endpoint'); }) as typeof fetch).simulate(new Uint8Array([1]))).rejects.toThrow('Sell simulation RPC unavailable');
  });

  it('sends an equal interval portion without custom simulation', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-sell-mismatch-'));
    try {
      const config = testConfig({ DATA_DIR: dir });
      const wallets = createWalletStore(config);
      const wallet = Keypair.generate();
      const mint = Keypair.generate().publicKey.toBase58();
      wallets.add(bs58.encode(wallet.secretKey), 0.1);
      wallets.setSell(1, 6, 6);
      const store = createSellStore(dir);
      store.create('launch', mint, [{ walletPublicKey: wallet.publicKey.toBase58(), buySignature: 'buy', sellPercent: 100 }]);
      const job = store.list()[0];
      store.confirmedBuy(job.id, 1);
      const createSell = vi.fn(async (payload: Record<string, unknown>) => {
        expect(payload.amount).toBe(25108404966571);
        return new VersionedTransaction(new TransactionMessage({ payerKey: wallet.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58(), instructions: [SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: new PublicKey(mint), lamports: 1 })] }).compileToV0Message()).serialize();
      });
      const send = vi.fn();
      const sender: SenderClient = { async prepare(tx, signers) { tx.sign(signers); return { signed: tx.serialize(), signature: bs58.encode(tx.signatures[0]) }; }, send };
      const account = (amount: string) => ({ mint, owner: wallet.publicKey.toBase58(), uiTokenAmount: { amount } });
      const simulator = { simulate: vi.fn(async () => ({ err: null, preTokenBalances: [account('150650429799426')], postTokenBalances: [account((150650429799426n - 45195128n).toString())] })) };
      const rpc = { getParsedTokenAccountsByOwner: vi.fn(async () => ({ value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: '150650429799426', decimals: 6 } } } } } }] })) } as unknown as Connection;
      const worker = createRealSellWorker(config, store, wallets, { createSell }, rpc, sender, simulator);
      await worker.tick();
      expect(store.get(job.id)).toMatchObject({ state: 'submitted', sellSignature: expect.any(String) });
      expect(store.steps(job.id)).toHaveLength(1);
      expect(createSell).toHaveBeenCalledOnce();
      expect(simulator.simulate).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledOnce();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('skips an interval build error and still sells the remaining balance in the last slot', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-interval-skip-'));
    try {
      const config = testConfig({ DATA_DIR: dir });
      const wallets = createWalletStore(config);
      const key = Keypair.generate();
      const mint = Keypair.generate().publicKey.toBase58();
      wallets.add(bs58.encode(key.secretKey), 0.1);
      wallets.setSell(1, 3, 3);
      const store = createSellStore(dir);
      store.create('launch', mint, [{ walletPublicKey: key.publicKey.toBase58(), buySignature: 'buy', sellPercent: 100 }]);
      const id = store.list()[0].id;
      store.confirmedBuy(id, 1);
      const createSell = vi.fn(async () => {
        if (createSell.mock.calls.length === 1) throw new Error('PumpDev unavailable');
        return new VersionedTransaction(new TransactionMessage({ payerKey: key.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58(), instructions: [SystemProgram.transfer({ fromPubkey: key.publicKey, toPubkey: new PublicKey(mint), lamports: 1 })] }).compileToV0Message()).serialize();
      });
      const balances = ['1000000', '666667', '0'];
      let reads = 0;
      const getParsedTokenAccountsByOwner = vi.fn(async () => ({ value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: balances[reads++] ?? '0', decimals: 6 } } } } } }] }));
      const sendRawTransaction = vi.fn(async () => 'sent');
      const worker = createSellWorker(config, store, wallets, { createSell }, { getParsedTokenAccountsByOwner, getTransaction: vi.fn(async () => ({ meta: { err: null } })), sendRawTransaction } as unknown as Connection);
      for (let i = 0; i < 6; i++) await worker.tick();
      expect(store.get(id)?.state).toBe('confirmed');
      expect(store.steps(id).map(step => step.state)).toEqual(['skipped', 'confirmed']);
      expect(store.finalAttempts(id).map(attempt => attempt.state)).toEqual(['confirmed']);
      expect(sendRawTransaction).toHaveBeenCalledTimes(2);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('finishes without a sale when the wallet has no tokens at the first interval', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-empty-start-'));
    try {
      const config = testConfig({ DATA_DIR: dir });
      const wallets = createWalletStore(config);
      const key = Keypair.generate();
      const mint = Keypair.generate().publicKey.toBase58();
      wallets.add(bs58.encode(key.secretKey), 0.1);
      wallets.setSell(1, 3, 3);
      const store = createSellStore(dir);
      store.create('launch', mint, [{ walletPublicKey: key.publicKey.toBase58(), buySignature: 'buy', sellPercent: 100 }]);
      const id = store.list()[0].id;
      store.confirmedBuy(id, 1);
      const createSell = vi.fn();
      const worker = createSellWorker(config, store, wallets, { createSell }, { getParsedTokenAccountsByOwner: vi.fn(async () => ({ value: [] })) } as unknown as Connection);
      await worker.tick();
      expect(store.get(id)?.state).toBe('confirmed');
      expect(createSell).not.toHaveBeenCalled();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('keeps an expired signed sale for review without building a replacement', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-sell-expired-'));
    try {
      const config = testConfig({ DATA_DIR: dir });
      const store = createSellStore(dir);
      const wallet = Keypair.generate();
      store.create('launch', Keypair.generate().publicKey.toBase58(), [{ walletPublicKey: wallet.publicKey.toBase58(), buySignature: 'buy', sellPercent: 100 }]);
      const id = store.list()[0].id;
      store.confirmedBuy(id, 1);
      expect(store.claim(id)).toBe(true);
      const tx = new VersionedTransaction(new TransactionMessage({ payerKey: wallet.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58(), instructions: [] }).compileToV0Message());
      tx.sign([wallet]);
      expect(store.submitted(id, bs58.encode(tx.signatures[0]), '30', tx.serialize())).toBe(true);
      const db = new Database(path.join(dir, 'deployer.sqlite'));
      db.prepare('UPDATE sell_jobs SET next_attempt_at = 0 WHERE id = ?').run(id);
      db.close();
      const createSell = vi.fn();
      const rpc = { getTransaction: vi.fn(async () => null), getSignatureStatuses: vi.fn(async () => ({ value: [null] })), isBlockhashValid: vi.fn(async () => ({ value: false })), sendRawTransaction: vi.fn() } as unknown as Connection;
      const worker = createSellWorker(config, createSellStore(dir), { snapshot: () => ({ mode: 'single', jitoTipSol: 0.0001, wallets: [] }) }, { createSell }, rpc);
      await worker.tick();
      expect(store.get(id)).toMatchObject({ state: 'needs_review', signedTransaction: expect.any(Buffer) });
      expect(store.steps(id)[0].state).toBe('submitted');
      expect(createSell).not.toHaveBeenCalled();
      expect(rpc.sendRawTransaction).not.toHaveBeenCalled();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('finishes a queued liquidation without trading when its tracked mint has zero balance', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-clear-empty-'));
    try {
      const config = testConfig({ DATA_DIR: dir });
      const wallets = createWalletStore(config);
      const key = Keypair.generate();
      const mint = Keypair.generate().publicKey.toBase58();
      wallets.add(bs58.encode(key.secretKey), 0.1);
      wallets.setSell(1, 3, 3);
      const store = createSellStore(dir);
      store.create('launch', mint, [{ walletPublicKey: key.publicKey.toBase58(), buySignature: 'buy', sellPercent: 100 }]);
      expect(wallets.clearSell(1)).toEqual([mint]);
      const createSell = vi.fn();
      const worker = createSellWorker(config, store, wallets, { createSell }, { getParsedTokenAccountsByOwner: vi.fn(async () => ({ value: [] })) } as unknown as Connection);
      await worker.tick();
      expect(store.list().find(job => job.isLiquidation)?.state).toBe('confirmed');
      expect(createSell).not.toHaveBeenCalled();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('queues one liquidation, waits for an existing signature, and sells the remaining tracked mint', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-clear-liquidate-'));
    try {
      const config = testConfig({ DATA_DIR: dir });
      const wallets = createWalletStore(config);
      const key = Keypair.generate();
      const mint = Keypair.generate().publicKey.toBase58();
      wallets.add(bs58.encode(key.secretKey), 0.1);
      wallets.setSell(1, 3, 3);
      const store = createSellStore(dir);
      store.create('launch', mint, [{ walletPublicKey: key.publicKey.toBase58(), buySignature: 'buy', sellPercent: 100 }]);
      const oldId = store.list()[0].id;
      const db = new Database(path.join(dir, 'deployer.sqlite'));
      db.prepare("UPDATE sell_jobs SET state = 'submitted', planned_count = 3, sell_signature = 'old-sig' WHERE id = ?").run(oldId);
      db.close();
      expect(wallets.clearSell(1)).toEqual([mint]);
      const liquidation = store.list().find(job => job.isLiquidation)!;
      expect(store.get(oldId)).toMatchObject({ state: 'submitted', cancelAfterConfirmation: 1 });
      let oldConfirmed = false;
      let balanceReads = 0;
      const getParsedTokenAccountsByOwner = vi.fn(async () => ({ value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: balanceReads++ === 0 ? '1000000' : '0', decimals: 6 } } } } } }] }));
      const getTransaction = vi.fn(async (signature: string) => signature === 'old-sig' && !oldConfirmed ? null : { meta: { err: null } });
      const createSell = vi.fn(async (payload: Record<string, unknown>) => {
        expect(payload).toMatchObject({ mint, action: 'sell', amount: '100%' });
        return new VersionedTransaction(new TransactionMessage({ payerKey: key.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58(), instructions: [SystemProgram.transfer({ fromPubkey: key.publicKey, toPubkey: new PublicKey(mint), lamports: 1 })] }).compileToV0Message()).serialize();
      });
      let worker = createSellWorker(config, store, wallets, { createSell }, { getParsedTokenAccountsByOwner, getTransaction, sendRawTransaction: vi.fn(async () => 'sent') } as unknown as Connection);
      await worker.tick();
      await worker.tick();
      expect(createSell).not.toHaveBeenCalled();
      oldConfirmed = true;
      await worker.tick();
      expect(store.get(oldId)?.state).toBe('cancelled');
      worker = createSellWorker(config, createSellStore(dir), wallets, { createSell }, { getParsedTokenAccountsByOwner, getTransaction, sendRawTransaction: vi.fn(async () => 'sent') } as unknown as Connection);
      await worker.tick();
      expect(store.get(liquidation.id)).toMatchObject({ state: 'submitted', isLiquidation: 1 });
      expect(wallets.clearSell(1)).toEqual([]);
      await worker.tick();
      await worker.tick();
      expect(store.get(liquidation.id)?.state).toBe('confirmed');
      expect(store.finalAttempts(liquidation.id).map(attempt => attempt.amount)).toEqual(['100%']);
      expect(createSell).toHaveBeenCalledOnce();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('clears remaining sales while retaining an already submitted signature', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-sell-clear-'));
    try {
      const config = testConfig({ DATA_DIR: dir });
      const wallets = createWalletStore(config);
      const key = Keypair.generate();
      wallets.add(bs58.encode(key.secretKey), 0.1);
      wallets.setSell(1, 3, 3);
      const store = createSellStore(dir);
      store.create('launch', Keypair.generate().publicKey.toBase58(), [{ walletPublicKey: key.publicKey.toBase58(), buySignature: 'buy', sellPercent: 100 }]);
      const id = store.list()[0].id;
      store.confirmedBuy(id, 1);
      expect(store.claim(id, { count: 3, durationSeconds: 3, percent: 100, firstDueAt: 2, targetAmountRaw: '1000000', tokenDecimals: 6 })).toBe(true);
      expect(store.submitted(id, 'signature', '0.3')).toBe(true);
      wallets.clearSell(1);
      expect(store.get(id)).toMatchObject({ state: 'submitted', cancelAfterConfirmation: 1 });
      store.confirmStep(id);
      expect(store.get(id)).toMatchObject({ state: 'cancelled', completedCount: 1 });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('returns a failed final sale to the balance queue', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-sell-failed-cleanup-'));
    try {
      const config = testConfig({ DATA_DIR: dir });
      const store = createSellStore(dir);
      store.create('launch', Keypair.generate().publicKey.toBase58(), [{ walletPublicKey: 'wallet', buySignature: 'buy', sellPercent: 100 }]);
      const id = store.list()[0].id;
      const db = new Database(path.join(dir, 'deployer.sqlite'));
      db.prepare("UPDATE sell_jobs SET state = 'submitted', planned_count = 3, completed_count = 3, cleanup_attempted = 1, sell_signature = 'cleanup-sig' WHERE id = ?").run(id);
      db.close();
      const createSell = vi.fn();
      const worker = createSellWorker(config, store, { snapshot: () => ({ mode: 'single', jitoTipSol: 0.03, wallets: [] }) }, { createSell }, { getTransaction: vi.fn(async () => ({ meta: { err: { InstructionError: [0, 'Custom'] } } })) } as unknown as Connection);
      await worker.tick();
      expect(store.get(id)).toMatchObject({ state: 'checking_balance', cleanupAttempted: 0 });
      await worker.tick();
      expect(createSell).not.toHaveBeenCalled();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('uses two equal portions and a final full-balance sale across a restart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-sell-cleanup-'));
    try {
      const config = testConfig({ DATA_DIR: dir });
      const wallets = createWalletStore(config);
      const key = Keypair.generate();
      const mint = Keypair.generate().publicKey.toBase58();
      wallets.add(bs58.encode(key.secretKey), 0.1);
      wallets.setSell(1, 3, 3);
      const store = createSellStore(dir);
      store.create('launch', mint, [{ walletPublicKey: key.publicKey.toBase58(), buySignature: 'buy', sellPercent: 100 }]);
      const id = store.list()[0].id;
      store.confirmedBuy(id, 1);
      const amounts: unknown[] = [];
      const createSell = vi.fn(async (payload: Record<string, unknown>) => {
        amounts.push(payload.amount);
        return new VersionedTransaction(new TransactionMessage({ payerKey: key.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58(), instructions: [SystemProgram.transfer({ fromPubkey: key.publicKey, toPubkey: new PublicKey(mint), lamports: 1 })] }).compileToV0Message()).serialize();
      });
      let reads = 0;
      const getParsedTokenAccountsByOwner = vi.fn(async () => ({ value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: ['1000000', '10', '0'][reads++] ?? '0', decimals: 6 } } } } } }] }));
      let cleanupConfirmed = false;
      const getTransaction = vi.fn(async () => amounts.length === 3 && !cleanupConfirmed ? null : { meta: { err: null } });
      const sendRawTransaction = vi.fn(async () => { if (amounts.length === 3) throw new Error('RPC timeout'); return 'sent'; });
      const rpc = { getParsedTokenAccountsByOwner, getTransaction, sendRawTransaction } as unknown as Connection;
      let worker = createSellWorker(config, store, wallets, { createSell }, rpc);
      for (let step = 0; step < 2; step++) { await worker.tick(); await worker.tick(); }
      expect(store.get(id)).toMatchObject({ state: 'checking_balance', completedCount: 2 });
      await worker.tick();
      expect(store.get(id)).toMatchObject({ state: 'submitted', cleanupAttempted: 1 });
      expect(amounts).toEqual([333333, 333333, '100%']);
      worker = createSellWorker(config, createSellStore(dir), wallets, { createSell }, rpc);
      await worker.tick();
      expect(store.get(id)?.state).toBe('submitted');
      expect(createSell).toHaveBeenCalledTimes(3);
      cleanupConfirmed = true;
      await worker.tick();
      expect(store.get(id)?.state).toBe('verifying_balance');
      await worker.tick();
      expect(store.get(id)?.state).toBe('confirmed');
      expect(store.steps(id).map(step => step.state)).toEqual(['confirmed', 'confirmed']);
      expect(store.finalAttempts(id).map(attempt => attempt.state)).toEqual(['confirmed']);
      expect(createSell).toHaveBeenCalledTimes(3);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('rechecks a residual and submits another final sale until the balance is zero', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-sell-residual-'));
    try {
      const config = testConfig({ DATA_DIR: dir });
      const wallets = createWalletStore(config);
      const key = Keypair.generate();
      const mint = Keypair.generate().publicKey.toBase58();
      wallets.add(bs58.encode(key.secretKey), 0.1);
      wallets.setSell(1, 3, 3);
      const store = createSellStore(dir);
      store.create('launch', mint, [{ walletPublicKey: key.publicKey.toBase58(), buySignature: 'buy', sellPercent: 100 }]);
      const id = store.list()[0].id;
      const db = new Database(path.join(dir, 'deployer.sqlite'));
      db.prepare("UPDATE sell_jobs SET state = 'checking_balance', planned_count = 3, completed_count = 2, target_amount_raw = '1000000', token_decimals = 6 WHERE id = ?").run(id);
      db.close();
      let tokenBalance = '10';
      const getParsedTokenAccountsByOwner = vi.fn(async () => ({ value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: tokenBalance, decimals: 6 } } } } } }] }));
      const createSell = vi.fn(async () => new VersionedTransaction(new TransactionMessage({ payerKey: key.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58(), instructions: [SystemProgram.transfer({ fromPubkey: key.publicKey, toPubkey: new PublicKey(mint), lamports: 1 })] }).compileToV0Message()).serialize());
      const worker = createSellWorker(config, store, wallets, { createSell }, { getParsedTokenAccountsByOwner, getTransaction: vi.fn(async () => ({ meta: { err: null } })), sendRawTransaction: vi.fn(async () => 'sent') } as unknown as Connection);
      await worker.tick();
      await worker.tick();
      await worker.tick();
      expect(store.get(id)).toMatchObject({ state: 'checking_balance', cleanupAttempted: 0 });
      await worker.tick();
      expect(createSell).toHaveBeenCalledTimes(2);
      expect(store.finalAttempts(id)).toHaveLength(2);
      await worker.tick();
      tokenBalance = '0';
      await worker.tick();
      expect(store.get(id)?.state).toBe('confirmed');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('rebuilds a final sale from a fresh balance after simulation errors without broadcasting them', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-18T00:00:00Z'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-final-simulation-'));
    try {
      const config = testConfig({ DATA_DIR: dir });
      const wallets = createWalletStore(config);
      const key = Keypair.generate();
      const mint = Keypair.generate().publicKey.toBase58();
      wallets.add(bs58.encode(key.secretKey), 0.1);
      wallets.setSell(1, 3, 3);
      const store = createSellStore(dir);
      store.create('launch', mint, [{ walletPublicKey: key.publicKey.toBase58(), buySignature: 'buy', sellPercent: 100 }]);
      const id = store.list()[0].id;
      const db = new Database(path.join(dir, 'deployer.sqlite'));
      db.prepare("UPDATE sell_jobs SET state = 'checking_balance', planned_count = 3, completed_count = 2, target_amount_raw = '30', token_decimals = 6 WHERE id = ?").run(id);
      db.close();
      const balances = ['10', '20', '30', '0'];
      let reads = 0;
      const getParsedTokenAccountsByOwner = vi.fn(async () => ({ value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: balances[reads++] ?? '0', decimals: 6 } } } } } }] }));
      const createSell = vi.fn(async () => new VersionedTransaction(new TransactionMessage({ payerKey: key.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58(), instructions: [SystemProgram.transfer({ fromPubkey: key.publicKey, toPubkey: new PublicKey(mint), lamports: 1 })] }).compileToV0Message()).serialize());
      const send = vi.fn();
      const sender: SenderClient = { async prepare(tx, signers) { tx.sign(signers); return { signed: tx.serialize(), signature: bs58.encode(tx.signatures[0]) }; }, send };
      const simulator = { simulate: vi.fn(async () => {
        const attempt = simulator.simulate.mock.calls.length;
        if (attempt === 1) return { err: { InstructionError: [0, 'Custom'] } };
        if (attempt === 2) throw new Error('Simulation RPC unavailable');
        const entry = (amount: string) => ({ mint, owner: key.publicKey.toBase58(), uiTokenAmount: { amount } });
        return { err: null, preTokenBalances: [entry('30')], postTokenBalances: [entry('0')] };
      }) };
      const rpc = { getParsedTokenAccountsByOwner, getTransaction: vi.fn(async () => ({ meta: { err: null } })) } as unknown as Connection;
      const worker = createRealSellWorker(config, store, wallets, { createSell }, rpc, sender, simulator);
      await worker.tick();
      expect(store.get(id)).toMatchObject({ state: 'checking_balance', cleanupAttempted: 0 });
      expect(store.finalAttempts(id)).toHaveLength(0);
      expect(send).not.toHaveBeenCalled();
      vi.setSystemTime(new Date(Date.now() + 5000));
      await worker.tick();
      expect(store.finalAttempts(id)).toHaveLength(0);
      expect(send).not.toHaveBeenCalled();
      vi.setSystemTime(new Date(Date.now() + 5000));
      await worker.tick();
      expect(store.get(id)?.state).toBe('submitted');
      expect(store.finalAttempts(id)).toHaveLength(1);
      expect(send).toHaveBeenCalledOnce();
      await worker.tick();
      await worker.tick();
      expect(store.get(id)?.state).toBe('confirmed');
      expect(getParsedTokenAccountsByOwner).toHaveBeenCalledTimes(4);
      expect(createSell).toHaveBeenCalledTimes(3);
    } finally { vi.useRealTimers(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('preserves an unresolved final signature and retries from balance after expiry and restart', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-18T00:00:00Z'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-final-unresolved-'));
    try {
      const config = testConfig({ DATA_DIR: dir });
      const wallets = createWalletStore(config);
      const key = Keypair.generate();
      const mint = Keypair.generate().publicKey.toBase58();
      wallets.add(bs58.encode(key.secretKey), 0.1);
      wallets.setSell(1, 3, 3);
      const store = createSellStore(dir);
      store.create('launch', mint, [{ walletPublicKey: key.publicKey.toBase58(), buySignature: 'buy', sellPercent: 100 }]);
      const id = store.list()[0].id;
      const db = new Database(path.join(dir, 'deployer.sqlite'));
      db.prepare("UPDATE sell_jobs SET state = 'checking_balance', planned_count = 3, completed_count = 2, target_amount_raw = '10', token_decimals = 6 WHERE id = ?").run(id);
      db.close();
      const balances = ['10', '8'];
      let reads = 0;
      const getParsedTokenAccountsByOwner = vi.fn(async () => ({ value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: balances[reads++] ?? '8', decimals: 6 } } } } } }] }));
      const createSell = vi.fn(async () => new VersionedTransaction(new TransactionMessage({ payerKey: key.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58(), instructions: [SystemProgram.transfer({ fromPubkey: key.publicKey, toPubkey: new PublicKey(mint), lamports: 1 })] }).compileToV0Message()).serialize());
      const sender: SenderClient = { async prepare(tx, signers) { tx.sign(signers); return { signed: tx.serialize(), signature: bs58.encode(tx.signatures[0]) }; }, send: vi.fn() };
      const simulator = { simulate: vi.fn(async () => { const raw = reads === 1 ? '10' : '8'; const entry = (amount: string) => ({ mint, owner: key.publicKey.toBase58(), uiTokenAmount: { amount } }); return { err: null, preTokenBalances: [entry(raw)], postTokenBalances: [entry('0')] }; }) };
      const rpc = { getParsedTokenAccountsByOwner, getTransaction: vi.fn(async () => null), getSignatureStatuses: vi.fn(async () => ({ value: [null] })), isBlockhashValid: vi.fn(async () => ({ value: false })) } as unknown as Connection;
      let worker = createRealSellWorker(config, store, wallets, { createSell }, rpc, sender, simulator);
      await worker.tick();
      const oldSignature = store.get(id)?.sellSignature;
      expect(store.finalAttempts(id)).toHaveLength(1);
      vi.setSystemTime(new Date(Date.now() + 10000));
      worker = createRealSellWorker(config, createSellStore(dir), wallets, { createSell }, rpc, sender, simulator);
      await worker.tick();
      expect(store.get(id)?.state).toBe('checking_balance');
      expect(store.finalAttempts(id)[0]).toMatchObject({ signature: oldSignature, state: 'unresolved' });
      vi.setSystemTime(new Date(Date.now() + 5000));
      await worker.tick();
      expect(store.get(id)?.state).toBe('submitted');
      expect(store.finalAttempts(id)).toHaveLength(2);
      expect(store.finalAttempts(id)[1].signature).not.toBe(oldSignature);
      expect(getParsedTokenAccountsByOwner).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('allows only one process to claim a final sale', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-final-claim-'));
    try {
      const first = createSellStore(dir);
      first.create('launch', 'mint', [{ walletPublicKey: 'wallet', buySignature: 'buy', sellPercent: 100 }]);
      const id = first.list()[0].id;
      const db = new Database(path.join(dir, 'deployer.sqlite'));
      db.prepare("UPDATE sell_jobs SET state = 'checking_balance', planned_count = 3, completed_count = 2 WHERE id = ?").run(id);
      db.close();
      const second = createSellStore(dir);
      expect(first.claimCleanup(id)).toBe(true);
      expect(second.claimCleanup(id)).toBe(false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('finishes a submitted sale from the previous schema without scheduling another', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-sell-upgrade-'));
    try {
      const db = new Database(path.join(dir, 'deployer.sqlite'));
      db.exec(SELL_JOBS_SCHEMA);
      const id = Number(db.prepare("INSERT INTO sell_jobs (idempotency_key, mint, wallet_public_key, buy_signature, state, sell_signature) VALUES ('legacy', 'mint', 'wallet', 'buy', 'submitted', 'old-signature')").run().lastInsertRowid);
      db.close();
      const upgraded = createSellStore(dir);
      expect(upgraded.get(id)?.plannedCount).toBe(1);
      upgraded.confirmStep(id);
      expect(upgraded.get(id)).toMatchObject({ state: 'cancelled', completedCount: 1 });
      expect(upgraded.active()).toHaveLength(0);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('spreads equal portions across confirmed sales and uses the last slot for a full sale', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = new Date('2026-12-16T00:00:00Z');
    vi.setSystemTime(start);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-sell-interval-'));
    try {
      const config = testConfig({ DATA_DIR: dir });
      const wallets = createWalletStore(config);
      const key = Keypair.generate();
      const mint = Keypair.generate().publicKey.toBase58();
      wallets.add(bs58.encode(key.secretKey), 0.1);
      wallets.setSell(1, 120, 4);
      wallets.setSellHold(1, 30);
      const store = createSellStore(dir);
      store.create('launch', mint, [{ walletPublicKey: key.publicKey.toBase58(), buySignature: 'buy', sellPercent: 50 }]);
      const id = store.list()[0].id;
      store.confirmedBuy(id, Math.floor(start.getTime() / 1000) - 30);
      const createSell = vi.fn(async (payload: Record<string, unknown>) => {
        expect(payload).toMatchObject({ action: 'sell', denominatedInSol: 'false' });
        return new VersionedTransaction(new TransactionMessage({ payerKey: key.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58(), instructions: [SystemProgram.transfer({ fromPubkey: key.publicKey, toPubkey: new PublicKey(mint), lamports: 1 })] }).compileToV0Message()).serialize();
      });
      let tokenBalance = '1000000002';
      const getParsedTokenAccountsByOwner = vi.fn(async () => ({ value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: tokenBalance, decimals: 6 } } } } } }] }));
      let confirmed = false;
      const getTransaction = vi.fn(async () => confirmed ? { meta: { err: null } } : null);
      let sends = 0;
      const sendRawTransaction = vi.fn(async () => { if (++sends === 1) throw new Error('RPC timeout'); return 'sent'; });
      const rpc = { getTransaction, getParsedTokenAccountsByOwner, sendRawTransaction } as unknown as Connection;
      let worker = createSellWorker(config, store, wallets, { createSell }, rpc);
      await worker.tick();
      expect(store.get(id)).toMatchObject({ state: 'submitted', plannedCount: 4, targetAmountRaw: '1000000002' });
      expect(store.steps(id)).toHaveLength(1);
      worker = createSellWorker(config, createSellStore(dir), wallets, { createSell }, rpc);
      await worker.tick();
      expect(store.get(id)?.state).toBe('submitted');
      expect(createSell).toHaveBeenCalledOnce();
      confirmed = true;
      await worker.tick();
      expect(store.get(id)).toMatchObject({ state: 'scheduled', completedCount: 1 });
      expect(store.get(id)?.firstDueAt).toBe(start.getTime() / 1000);
      expect(sellDueAt(store.get(id)!, 30, 120, 4)).toBe(start.getTime() / 1000 + 30);
      wallets.setSell(1, 300, 3);
      await worker.tick();
      expect(createSell).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date(start.getTime() + 30_000));
      await worker.tick();
      await worker.tick();
      vi.setSystemTime(new Date(start.getTime() + 60_000));
      await worker.tick();
      await worker.tick();
      vi.setSystemTime(new Date(start.getTime() + 90_000));
      await worker.tick();
      expect(store.get(id)).toMatchObject({ state: 'submitted', completedCount: 3, plannedCount: 4 });
      await worker.tick();
      expect(store.get(id)).toMatchObject({ state: 'verifying_balance', completedCount: 3, plannedCount: 4, plannedDurationSeconds: 120 });
      expect(store.steps(id).map(step => step.state)).toEqual(['confirmed', 'confirmed', 'confirmed']);
      expect(store.steps(id).map(step => step.amount)).toEqual(['250', '250', '250']);
      expect(store.finalAttempts(id).map(attempt => attempt.amount)).toEqual(['100%']);
      tokenBalance = '0';
      await worker.tick();
      expect(store.get(id)?.state).toBe('confirmed');
      expect(getParsedTokenAccountsByOwner).toHaveBeenCalledTimes(3);
      expect(sendRawTransaction).toHaveBeenCalledTimes(4);
    } finally { vi.useRealTimers(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('allows only one worker to claim a due job', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-sell-test-'));
    try {
      const first = createSellStore(dir);
      first.create('launch', 'mint', [{ walletPublicKey: 'wallet', buySignature: 'buy', sellPercent: 100 }]);
      const id = first.list()[0].id;
      first.confirmedBuy(id, 1);
      const second = createSellStore(dir);
      expect(first.claim(id)).toBe(true);
      second.recoverBuilding();
      expect(second.claim(id)).toBe(false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('uses latest wallet settings, persists signature, and confirms the sell', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-sell-test-'));
    try {
      const config = testConfig({ DATA_DIR: dir });
      const wallets = createWalletStore(config);
      const key = Keypair.generate();
      const mint = Keypair.generate().publicKey.toBase58();
      wallets.add(bs58.encode(key.secretKey), 0.1);
      wallets.setSell(1, 3600, 3);
      wallets.setSellHold(1, 1200);
      const store = createSellStore(dir);
      store.create('launch', mint, [{ walletPublicKey: key.publicKey.toBase58(), buySignature: 'buy-sig', sellPercent: 50 }]);
      store.create('launch', mint, [{ walletPublicKey: key.publicKey.toBase58(), buySignature: 'buy-sig', sellPercent: 50 }]);
      expect(store.list()).toHaveLength(1);
      const recoveredStore = createSellStore(dir);
      const sellTx = new VersionedTransaction(new TransactionMessage({ payerKey: key.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58(), instructions: [SystemProgram.transfer({ fromPubkey: key.publicKey, toPubkey: new PublicKey(mint), lamports: 1 })] }).compileToV0Message());
      const createSell = vi.fn(async (payload: Record<string, unknown>) => { expect(payload).toMatchObject({ action: 'sell', amount: 333333, denominatedInSol: 'false', mint }); return sellTx.serialize(); });
      const getTransaction = vi.fn(async (signature: string) => signature === 'buy-sig' ? { meta: { err: null }, blockTime: Math.floor(Date.now() / 1000) - 60 } : { meta: { err: null } });
      const sendRawTransaction = vi.fn(async () => 'sell-sig');
      const getParsedTokenAccountsByOwner = vi.fn(async () => ({ value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: '1000000', decimals: 6 } } } } } }] }));
      const worker = createSellWorker(config, recoveredStore, wallets, { createSell }, { getTransaction, sendRawTransaction, getParsedTokenAccountsByOwner } as unknown as Connection);
      await worker.tick();
      expect(store.list()[0].state).toBe('scheduled');
      await worker.tick();
      expect(createSell).not.toHaveBeenCalled();
      wallets.setSell(1, 3, 3);
      wallets.setSellHold(1, 0);
      await worker.tick();
      expect(store.list()[0]).toMatchObject({ state: 'submitted', sellSignature: expect.any(String) });
      expect(sendRawTransaction).toHaveBeenCalledOnce();
      await worker.tick();
      expect(store.list()[0].state).toBe('scheduled');
      expect(createSell).toHaveBeenCalledOnce();
      expect(wallets.clearSell(1)).toEqual([mint]);
      expect(store.get(store.list().find(job => !job.isLiquidation)!.id)?.state).toBe('cancelled');
      expect(store.list().find(job => job.isLiquidation)?.state).toBe('liquidation_check');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('skips zero percent and cancels a removed wallet job', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-sell-test-'));
    try {
      const config = testConfig({ DATA_DIR: dir });
      const wallets = createWalletStore(config);
      const first = Keypair.generate();
      const second = Keypair.generate();
      wallets.add(bs58.encode(first.secretKey), 0.1);
      wallets.add(bs58.encode(second.secretKey), 0.1);
      wallets.setSell(2, 3, 3);
      const store = createSellStore(dir);
      store.create('launch', 'mint', [{ walletPublicKey: first.publicKey.toBase58(), buySignature: 'a', sellPercent: 0 }, { walletPublicKey: second.publicKey.toBase58(), buySignature: 'b', sellPercent: 50 }]);
      expect(store.list()).toHaveLength(1);
      wallets.remove(2);
      expect(store.list()[0].state).toBe('cancelled');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('rotates through multiple due jobs without starving an older wallet', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-sell-test-'));
    try {
      const config = testConfig({ DATA_DIR: dir });
      const wallets = createWalletStore(config);
      const keys = [Keypair.generate(), Keypair.generate()];
      const mint = Keypair.generate().publicKey.toBase58();
      for (const key of keys) wallets.add(bs58.encode(key.secretKey), 0.1);
      wallets.setSell(1, 3, 3);
      wallets.setSell(2, 3, 3);
      const store = createSellStore(dir);
      store.create('launch', mint, keys.map((key, index) => ({ walletPublicKey: key.publicKey.toBase58(), buySignature: `buy-${index}`, sellPercent: 100 })));
      for (const job of store.list()) store.confirmedBuy(job.id, 1);
      const createSell = vi.fn(async (payload: Record<string, unknown>) => {
        const payer = new PublicKey(payload.publicKey as string);
        return new VersionedTransaction(new TransactionMessage({ payerKey: payer, recentBlockhash: Keypair.generate().publicKey.toBase58(), instructions: [SystemProgram.transfer({ fromPubkey: payer, toPubkey: new PublicKey(mint), lamports: 1 })] }).compileToV0Message()).serialize();
      });
      const getParsedTokenAccountsByOwner = vi.fn(async () => ({ value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: '1000000', decimals: 6 } } } } } }] }));
      const worker = createSellWorker(config, store, wallets, { createSell }, { getTransaction: vi.fn(async () => null), sendRawTransaction: vi.fn(async () => 'sig'), getParsedTokenAccountsByOwner } as unknown as Connection);
      await worker.tick();
      await worker.tick();
      expect(createSell).toHaveBeenCalledTimes(2);
      expect(store.list().map(job => job.state)).toEqual(['submitted', 'submitted']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
