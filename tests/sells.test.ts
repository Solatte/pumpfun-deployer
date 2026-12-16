import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction, type Connection } from '@solana/web3.js';
import bs58 from 'bs58';
import Database from 'better-sqlite3';
import { createSellStore, createSellWorker, SELL_JOBS_SCHEMA } from '../src/sells.js';
import { createWalletStore } from '../src/wallets.js';
import { testConfig } from './test-helpers.js';

describe('durable auto-sells', () => {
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
      expect(store.steps(liquidation.id).map(step => step.amount)).toEqual(['100%']);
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
  it('retains an on-chain cleanup failure for review', async () => {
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
      expect(store.get(id)?.state).toBe('needs_review');
      await worker.tick();
      expect(createSell).not.toHaveBeenCalled();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('sweeps a positive residual once and confirms zero balance after a restart', async () => {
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
      const getTransaction = vi.fn(async () => amounts.length === 4 && !cleanupConfirmed ? null : { meta: { err: null } });
      const sendRawTransaction = vi.fn(async () => { if (amounts.length === 4) throw new Error('RPC timeout'); return 'sent'; });
      const rpc = { getParsedTokenAccountsByOwner, getTransaction, sendRawTransaction } as unknown as Connection;
      let worker = createSellWorker(config, store, wallets, { createSell }, rpc);
      for (let step = 0; step < 3; step++) { await worker.tick(); await worker.tick(); }
      expect(store.get(id)).toMatchObject({ state: 'checking_balance', completedCount: 3 });
      await worker.tick();
      expect(store.get(id)).toMatchObject({ state: 'submitted', cleanupAttempted: 1 });
      expect(amounts).toEqual(['0.3', '0.35', '0.35', '100%']);
      worker = createSellWorker(config, createSellStore(dir), wallets, { createSell }, rpc);
      await worker.tick();
      expect(store.get(id)?.state).toBe('submitted');
      expect(createSell).toHaveBeenCalledTimes(4);
      cleanupConfirmed = true;
      await worker.tick();
      expect(store.get(id)?.state).toBe('verifying_balance');
      await worker.tick();
      expect(store.get(id)?.state).toBe('confirmed');
      expect(store.steps(id).map(step => step.state)).toEqual(['confirmed', 'confirmed', 'confirmed', 'confirmed']);
      expect(createSell).toHaveBeenCalledTimes(4);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps a residual after cleanup for inspection without another trade', async () => {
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
      db.prepare("UPDATE sell_jobs SET state = 'checking_balance', planned_count = 3, completed_count = 3, target_amount_raw = '1000000', token_decimals = 6 WHERE id = ?").run(id);
      db.close();
      const getParsedTokenAccountsByOwner = vi.fn(async () => ({ value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: '10', decimals: 6 } } } } } }] }));
      const createSell = vi.fn(async () => new VersionedTransaction(new TransactionMessage({ payerKey: key.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58(), instructions: [SystemProgram.transfer({ fromPubkey: key.publicKey, toPubkey: new PublicKey(mint), lamports: 1 })] }).compileToV0Message()).serialize());
      const worker = createSellWorker(config, store, wallets, { createSell }, { getParsedTokenAccountsByOwner, getTransaction: vi.fn(async () => ({ meta: { err: null } })), sendRawTransaction: vi.fn(async () => 'sent') } as unknown as Connection);
      await worker.tick();
      await worker.tick();
      await worker.tick();
      expect(store.get(id)).toMatchObject({ state: 'needs_review', cleanupAttempted: 1 });
      await worker.tick();
      expect(createSell).toHaveBeenCalledOnce();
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
  it('spreads a total percentage across confirmed sales and resumes after restart', async () => {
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
      wallets.setSell(1, 300, 3);
      await worker.tick();
      expect(createSell).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date(start.getTime() + 30_000));
      await worker.tick();
      await worker.tick();
      vi.setSystemTime(new Date(start.getTime() + 90_000));
      await worker.tick();
      await worker.tick();
      await worker.tick();
      await worker.tick();
      expect(store.get(id)).toMatchObject({ state: 'checking_balance', completedCount: 4, plannedCount: 4, plannedDurationSeconds: 120 });
      expect(store.steps(id).map(step => step.state)).toEqual(['confirmed', 'confirmed', 'confirmed', 'confirmed']);
      expect(store.steps(id).map(step => step.amount)).toEqual(['300', '233.333334', '233.333334', '233.333334']);
      tokenBalance = '0';
      await worker.tick();
      expect(store.get(id)?.state).toBe('confirmed');
      expect(getParsedTokenAccountsByOwner).toHaveBeenCalledTimes(2);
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
      const store = createSellStore(dir);
      store.create('launch', mint, [{ walletPublicKey: key.publicKey.toBase58(), buySignature: 'buy-sig', sellPercent: 50 }]);
      store.create('launch', mint, [{ walletPublicKey: key.publicKey.toBase58(), buySignature: 'buy-sig', sellPercent: 50 }]);
      expect(store.list()).toHaveLength(1);
      const recoveredStore = createSellStore(dir);
      const sellTx = new VersionedTransaction(new TransactionMessage({ payerKey: key.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58(), instructions: [SystemProgram.transfer({ fromPubkey: key.publicKey, toPubkey: new PublicKey(mint), lamports: 1 })] }).compileToV0Message());
      const createSell = vi.fn(async (payload: Record<string, unknown>) => { expect(payload).toMatchObject({ action: 'sell', amount: '0.3', denominatedInSol: 'false', mint }); return sellTx.serialize(); });
      const getTransaction = vi.fn(async (signature: string) => signature === 'buy-sig' ? { meta: { err: null }, blockTime: Math.floor(Date.now() / 1000) - 60 } : { meta: { err: null } });
      const sendRawTransaction = vi.fn(async () => 'sell-sig');
      const getParsedTokenAccountsByOwner = vi.fn(async () => ({ value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: '1000000', decimals: 6 } } } } } }] }));
      const worker = createSellWorker(config, recoveredStore, wallets, { createSell }, { getTransaction, sendRawTransaction, getParsedTokenAccountsByOwner } as unknown as Connection);
      await worker.tick();
      expect(store.list()[0].state).toBe('scheduled');
      await worker.tick();
      expect(createSell).not.toHaveBeenCalled();
      wallets.setSell(1, 3, 3);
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
