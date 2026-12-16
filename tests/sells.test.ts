import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction, type Connection } from '@solana/web3.js';
import bs58 from 'bs58';
import Database from 'better-sqlite3';
import { createSellStore, createSellWorker } from '../src/sells.js';
import { createWalletStore } from '../src/wallets.js';
import { testConfig } from './test-helpers.js';

describe('durable auto-sells', () => {
  it('finishes a submitted sale from the previous schema without scheduling another', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-sell-upgrade-'));
    try {
      const store = createSellStore(dir);
      store.create('legacy', 'mint', [{ walletPublicKey: 'wallet', buySignature: 'buy', sellPercent: 50 }]);
      const id = store.list()[0].id;
      const db = new Database(path.join(dir, 'deployer.sqlite'));
      db.prepare("UPDATE sell_jobs SET state = 'submitted', sell_signature = 'old-signature' WHERE id = ?").run(id);
      db.close();
      const upgraded = createSellStore(dir);
      expect(upgraded.get(id)?.plannedCount).toBe(1);
      upgraded.confirmStep(id);
      expect(upgraded.get(id)).toMatchObject({ state: 'confirmed', completedCount: 1 });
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
      wallets.setSell(1, 30, 50, 90, 4);
      const store = createSellStore(dir);
      store.create('launch', mint, [{ walletPublicKey: key.publicKey.toBase58(), buySignature: 'buy', sellPercent: 50 }]);
      const id = store.list()[0].id;
      store.confirmedBuy(id, Math.floor(start.getTime() / 1000) - 30);
      const createSell = vi.fn(async (payload: Record<string, unknown>) => {
        expect(payload).toMatchObject({ action: 'sell', denominatedInSol: 'false' });
        return new VersionedTransaction(new TransactionMessage({ payerKey: key.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58(), instructions: [SystemProgram.transfer({ fromPubkey: key.publicKey, toPubkey: new PublicKey(mint), lamports: 1 })] }).compileToV0Message()).serialize();
      });
      const getParsedTokenAccountsByOwner = vi.fn(async () => ({ value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: '1000000002', decimals: 6 } } } } } }] }));
      let confirmed = false;
      const getTransaction = vi.fn(async () => confirmed ? { meta: { err: null } } : null);
      let sends = 0;
      const sendRawTransaction = vi.fn(async () => { if (++sends === 1) throw new Error('RPC timeout'); return 'sent'; });
      const rpc = { getTransaction, getParsedTokenAccountsByOwner, sendRawTransaction } as unknown as Connection;
      let worker = createSellWorker(config, store, wallets, { createSell }, rpc);
      await worker.tick();
      expect(store.get(id)).toMatchObject({ state: 'submitted', plannedCount: 4, targetAmountRaw: '500000001' });
      expect(store.steps(id)).toHaveLength(1);
      worker = createSellWorker(config, createSellStore(dir), wallets, { createSell }, rpc);
      await worker.tick();
      expect(store.get(id)?.state).toBe('submitted');
      expect(createSell).toHaveBeenCalledOnce();
      confirmed = true;
      await worker.tick();
      expect(store.get(id)).toMatchObject({ state: 'scheduled', completedCount: 1 });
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
      await worker.tick();
      expect(store.get(id)).toMatchObject({ state: 'confirmed', completedCount: 4 });
      expect(store.steps(id).map(step => step.state)).toEqual(['confirmed', 'confirmed', 'confirmed', 'confirmed']);
      expect(store.steps(id).map(step => step.amount)).toEqual(['125.000001', '125', '125', '125']);
      expect(getParsedTokenAccountsByOwner).toHaveBeenCalledOnce();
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
      wallets.setSell(1, 0, 50);
      const store = createSellStore(dir);
      store.create('launch', mint, [{ walletPublicKey: key.publicKey.toBase58(), buySignature: 'buy-sig', sellPercent: 50 }]);
      store.create('launch', mint, [{ walletPublicKey: key.publicKey.toBase58(), buySignature: 'buy-sig', sellPercent: 50 }]);
      expect(store.list()).toHaveLength(1);
      const recoveredStore = createSellStore(dir);
      const sellTx = new VersionedTransaction(new TransactionMessage({ payerKey: key.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58(), instructions: [SystemProgram.transfer({ fromPubkey: key.publicKey, toPubkey: new PublicKey(mint), lamports: 1 })] }).compileToV0Message());
      const createSell = vi.fn(async (payload: Record<string, unknown>) => { expect(payload).toMatchObject({ action: 'sell', amount: '0.75', denominatedInSol: 'false', mint }); return sellTx.serialize(); });
      const getTransaction = vi.fn(async (signature: string) => signature === 'buy-sig' ? { meta: { err: null }, blockTime: Math.floor(Date.now() / 1000) - 60 } : { meta: { err: null } });
      const sendRawTransaction = vi.fn(async () => 'sell-sig');
      const getParsedTokenAccountsByOwner = vi.fn(async () => ({ value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: '1000000', decimals: 6 } } } } } }] }));
      const worker = createSellWorker(config, recoveredStore, wallets, { createSell }, { getTransaction, sendRawTransaction, getParsedTokenAccountsByOwner } as unknown as Connection);
      await worker.tick();
      expect(store.list()[0].state).toBe('scheduled');
      wallets.setSell(1, 0, 0);
      await worker.tick();
      expect(createSell).not.toHaveBeenCalled();
      wallets.setSell(1, 3600, 75);
      await worker.tick();
      expect(createSell).not.toHaveBeenCalled();
      wallets.setSell(1, 0, 75);
      await worker.tick();
      expect(store.list()[0]).toMatchObject({ state: 'submitted', sellSignature: expect.any(String) });
      expect(sendRawTransaction).toHaveBeenCalledOnce();
      await worker.tick();
      expect(store.list()[0].state).toBe('confirmed');
      expect(createSell).toHaveBeenCalledOnce();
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
      wallets.setSell(2, 0, 50);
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
      wallets.setSell(1, 0, 100);
      wallets.setSell(2, 0, 100);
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
