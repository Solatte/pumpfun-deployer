import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction, type Connection } from '@solana/web3.js';
import bs58 from 'bs58';
import Database from 'better-sqlite3';
import { createBuyStore, createBuyWorker as createRealBuyWorker } from '../src/buys.js';
import type { SenderClient } from '../src/helius-sender.js';
import { createIdempotencyStore } from '../src/idempotency.js';
import { createSellStore } from '../src/sells.js';
import { createWalletStore } from '../src/wallets.js';
import { testConfig } from './test-helpers.js';

function createBuyWorker(...args: Parameters<typeof createRealBuyWorker>) {
  const rpc = args[5] as Connection;
  const sender: SenderClient = {
    async prepare(tx, signers) { tx.sign(signers); return { signed: tx.serialize(), signature: bs58.encode(tx.signatures[0]) }; },
    async send(signed) { await rpc.sendRawTransaction(signed); }
  };
  return createRealBuyWorker(...args.slice(0, 6) as Parameters<typeof createRealBuyWorker>, sender);
}

describe('durable delayed buys', () => {
  it('starts zero-delay overflow buyers only after create confirms, one job at a time', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-overflow-buys-'));
    try {
      const config = testConfig({ DATA_DIR: dir });
      const wallets = createWalletStore(config);
      const keys = Array.from({ length: 3 }, () => Keypair.generate());
      for (const key of keys) wallets.add(bs58.encode(key.secretKey), 0.1);
      const mint = Keypair.generate().publicKey.toBase58();
      const intents = keys.slice(1).map(key => ({ walletPublicKey: key.publicKey.toBase58(), amountSol: 0.1, delaySeconds: 0, sellPercent: 100 }));
      createIdempotencyStore(dir).reserveSubmission({ key: 'overflow', requestHash: 'hash', mint, signatures: ['create-sig', 'bundle-buy'], metadataUri: 'uri', buyAmountSol: 0.1 }, [], intents);
      const store = createBuyStore(dir);
      let createConfirmed = false;
      const getTransaction = vi.fn(async (signature: string) => signature === 'create-sig' && createConfirmed ? { meta: { err: null }, blockTime: 1 } : null);
      const createTrade = vi.fn(async (payload: Record<string, unknown>) => {
        const payer = new PublicKey(payload.publicKey as string);
        return new VersionedTransaction(new TransactionMessage({ payerKey: payer, recentBlockhash: Keypair.generate().publicKey.toBase58(), instructions: [SystemProgram.transfer({ fromPubkey: payer, toPubkey: new PublicKey(mint), lamports: 1 })] }).compileToV0Message()).serialize();
      });
      const sendRawTransaction = vi.fn(async () => 'sent');
      const rpc = { getTransaction, sendRawTransaction } as unknown as Connection;
      const sells = createSellStore(dir);
      let worker = createBuyWorker(config, store, wallets, { buildBuy: createTrade }, sells, rpc);
      await worker.tick();
      await worker.tick();
      expect(createTrade).not.toHaveBeenCalled();
      expect(store.list().map(job => job.state)).toEqual(['awaiting_create', 'awaiting_create']);
      createConfirmed = true;
      await worker.tick();
      await worker.tick();
      expect(store.list().map(job => job.state)).toEqual(['scheduled', 'scheduled']);
      await worker.tick();
      expect(createTrade).toHaveBeenCalledOnce();
      await worker.tick();
      expect(createTrade).toHaveBeenCalledTimes(2);
      expect(sendRawTransaction).toHaveBeenCalledTimes(2);
      expect(store.list().map(job => job.state)).toEqual(['submitted', 'submitted']);
      worker = createBuyWorker(config, createBuyStore(dir), wallets, { buildBuy: createTrade }, sells, rpc);
      await worker.tick();
      await worker.tick();
      expect(createTrade).toHaveBeenCalledTimes(2);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('schedules each wallet from confirmed creation, signs once, and creates a sell job after buy confirmation', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-buy-test-'));
    try {
      const config = testConfig({ DATA_DIR: dir });
      const wallets = createWalletStore(config);
      const first = Keypair.generate();
      const second = Keypair.generate();
      const mint = Keypair.generate().publicKey.toBase58();
      wallets.add(bs58.encode(first.secretKey), 0.1);
      wallets.add(bs58.encode(second.secretKey), 0.2);
      wallets.setBuyDelay(1, 0);
      wallets.setBuyDelay(2, 3600);
      wallets.setSell(1, 5, 5);
      const idempotency = createIdempotencyStore(dir);
      idempotency.reserveSubmission({ key: 'launch', requestHash: 'hash', mint, signatures: ['create-sig'], metadataUri: 'uri', buyAmountSol: 0 }, [], [
        { walletPublicKey: first.publicKey.toBase58(), amountSol: 0.1, delaySeconds: 0, sellPercent: 100 },
        { walletPublicKey: second.publicKey.toBase58(), amountSol: 0.2, delaySeconds: 3600, sellPercent: 0 }
      ]);
      const store = createBuyStore(dir);
      expect(store.list()).toHaveLength(2);
      const firstJob = () => store.list().find(job => job.walletPublicKey === first.publicKey.toBase58())!;
      const secondJob = () => store.list().find(job => job.walletPublicKey === second.publicKey.toBase58())!;
      const tx = new VersionedTransaction(new TransactionMessage({ payerKey: first.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58(), instructions: [SystemProgram.transfer({ fromPubkey: first.publicKey, toPubkey: new PublicKey(mint), lamports: 1 })] }).compileToV0Message());
      const createTrade = vi.fn(async (payload: Record<string, unknown>) => {
        expect(payload).toMatchObject({ mint, amountSol: 0.1 });
        return tx.serialize();
      });
      let buyLanded = false;
      const getTransaction = vi.fn(async (signature: string) => signature === 'create-sig' ? { meta: { err: null }, blockTime: Math.floor(Date.now() / 1000) - 5 } : buyLanded ? { meta: { err: null } } : null);
      const sendRawTransaction = vi.fn(async () => 'buy-sig');
      const sells = createSellStore(dir);
      const worker = createBuyWorker(config, createBuyStore(dir), wallets, { buildBuy: createTrade }, sells, { getTransaction, sendRawTransaction } as unknown as Connection);
      await worker.tick();
      await worker.tick();
      expect(store.list().map(job => job.state)).toEqual(['scheduled', 'scheduled']);
      await worker.tick();
      expect(firstJob()).toMatchObject({ state: 'submitted', buySignature: expect.any(String) });
      expect(secondJob().state).toBe('scheduled');
      expect(sendRawTransaction).toHaveBeenCalledOnce();
      await worker.tick();
      await worker.tick();
      expect(createTrade).toHaveBeenCalledOnce();
      expect(sells.list()).toHaveLength(0);
      buyLanded = true;
      await worker.tick();
      await worker.tick();
      expect(firstJob().state).toBe('confirmed');
      expect(sells.list()).toMatchObject([{ buySignature: firstJob().buySignature }]);
      const restarted = createBuyWorker(config, createBuyStore(dir), wallets, { buildBuy: createTrade }, sells, { getTransaction, sendRawTransaction } as unknown as Connection);
      await restarted.tick();
      expect(createTrade).toHaveBeenCalledOnce();
      expect(sells.list()).toHaveLength(1);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('cancels pending buys when a wallet is removed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-buy-test-'));
    try {
      const config = testConfig({ DATA_DIR: dir });
      const wallets = createWalletStore(config);
      const first = Keypair.generate();
      const second = Keypair.generate();
      wallets.add(bs58.encode(first.secretKey), 0);
      wallets.add(bs58.encode(second.secretKey), 0.1);
      createIdempotencyStore(dir).reserveSubmission({ key: 'launch', requestHash: 'hash', mint: 'mint', signatures: ['create'], metadataUri: 'uri', buyAmountSol: 0 }, [], [{ walletPublicKey: second.publicKey.toBase58(), amountSol: 0.1, delaySeconds: 60, sellPercent: 0 }]);
      wallets.remove(2);
      expect(createBuyStore(dir).list()[0].state).toBe('cancelled');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('keeps a signed buy after broadcast uncertainty and never builds a replacement', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-buy-test-'));
    try {
      const config = testConfig({ DATA_DIR: dir });
      const wallets = createWalletStore(config);
      const buyer = Keypair.generate();
      const mint = Keypair.generate().publicKey.toBase58();
      wallets.add(bs58.encode(buyer.secretKey), 0.1);
      createIdempotencyStore(dir).reserveSubmission({ key: 'uncertain', requestHash: 'hash', mint, signatures: ['create'], metadataUri: 'uri', buyAmountSol: 0 }, [], [{ walletPublicKey: buyer.publicKey.toBase58(), amountSol: 0.1, delaySeconds: 0, sellPercent: 0 }]);
      const tx = new VersionedTransaction(new TransactionMessage({ payerKey: buyer.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58(), instructions: [SystemProgram.transfer({ fromPubkey: buyer.publicKey, toPubkey: new PublicKey(mint), lamports: 1 })] }).compileToV0Message());
      const createTrade = vi.fn(async () => tx.serialize());
      const getTransaction = vi.fn(async (signature: string) => signature === 'create' ? { meta: { err: null }, blockTime: 1 } : null);
      const sendRawTransaction = vi.fn(async () => { throw new Error('RPC timeout'); });
      const rpc = { getTransaction, sendRawTransaction } as unknown as Connection;
      const store = createBuyStore(dir);
      const worker = createBuyWorker(config, store, wallets, { buildBuy: createTrade }, createSellStore(dir), rpc);
      await worker.tick();
      await worker.tick();
      expect(store.list()[0]).toMatchObject({ state: 'submitted', buySignature: expect.any(String), signedTransaction: expect.any(Buffer) });
      const restarted = createBuyWorker(config, createBuyStore(dir), wallets, { buildBuy: createTrade }, createSellStore(dir), rpc);
      await restarted.tick();
      expect(createTrade).toHaveBeenCalledOnce();
      expect(store.list()[0].state).toBe('submitted');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('marks an unrecorded buy expired after its blockhash expires without placing another order', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-buy-test-'));
    try {
      const config = testConfig({ DATA_DIR: dir });
      const wallets = createWalletStore(config);
      const buyer = Keypair.generate();
      const mint = Keypair.generate().publicKey.toBase58();
      wallets.add(bs58.encode(buyer.secretKey), 0.1);
      createIdempotencyStore(dir).reserveSubmission({ key: 'expired', requestHash: 'hash', mint, signatures: ['create'], metadataUri: 'uri', buyAmountSol: 0 }, [], [{ walletPublicKey: buyer.publicKey.toBase58(), amountSol: 0.1, delaySeconds: 0, sellPercent: 100 }]);
      const tx = new VersionedTransaction(new TransactionMessage({ payerKey: buyer.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58(), instructions: [SystemProgram.transfer({ fromPubkey: buyer.publicKey, toPubkey: new PublicKey(mint), lamports: 1 })] }).compileToV0Message());
      const createTrade = vi.fn(async () => tx.serialize());
      const rpc = { getTransaction: vi.fn(async (signature: string) => signature === 'create' ? { meta: { err: null }, blockTime: 1 } : null), getSignatureStatuses: vi.fn(async () => ({ value: [null] })), isBlockhashValid: vi.fn(async () => ({ value: false })), sendRawTransaction: vi.fn(async () => 'sig') } as unknown as Connection;
      const store = createBuyStore(dir);
      const sells = createSellStore(dir);
      const worker = createBuyWorker(config, store, wallets, { buildBuy: createTrade }, sells, rpc);
      await worker.tick();
      await worker.tick();
      const db = new Database(path.join(dir, 'deployer.sqlite'));
      db.prepare('UPDATE buy_jobs SET next_attempt_at = 0').run();
      db.close();
      await worker.tick();
      expect(store.list()[0]).toMatchObject({ state: 'expired', buySignature: expect.any(String), signedTransaction: null });
      expect(sells.list()).toHaveLength(0);
      expect(createTrade).toHaveBeenCalledOnce();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
