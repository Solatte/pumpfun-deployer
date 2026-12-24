import { describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWalletStore, deriveWalletKeypair } from '../src/wallets.js';
import { createSellStore, SELL_JOBS_SCHEMA } from '../src/sells.js';
import Database from 'better-sqlite3';
import { testConfig } from './test-helpers.js';

describe('wallet configuration', () => {
  it('rejects invalid recovery phrases before touching wallet storage', () => {
    expect(() => deriveWalletKeypair('not a valid phrase', 0)).toThrow('WALLET_SEED_PHRASE must be a valid BIP-39 mnemonic');
    expect(() => deriveWalletKeypair(testConfig().WALLET_SEED_PHRASE, -1)).toThrow('Invalid wallet derivation index');
  });
  it('disables legacy rules and cancels unsent jobs on migration', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-wallet-upgrade-'));
    try {
      const db = new Database(path.join(dir, 'deployer.sqlite'));
      db.exec("CREATE TABLE wallets (position INTEGER PRIMARY KEY, public_key TEXT NOT NULL UNIQUE, secret BLOB NOT NULL, amount_sol REAL NOT NULL, sell_hold_seconds INTEGER NOT NULL, sell_percent REAL NOT NULL)");
      db.prepare("INSERT INTO wallets VALUES (1, 'wallet', ?, 0.1, 30, 100)").run(Buffer.from('encrypted'));
      db.exec(SELL_JOBS_SCHEMA);
      db.prepare("INSERT INTO sell_jobs (idempotency_key, mint, wallet_public_key, buy_signature, state) VALUES ('old', 'mint', 'wallet', 'buy', 'awaiting_buy')").run();
      db.prepare("INSERT INTO sell_jobs (idempotency_key, mint, wallet_public_key, buy_signature, state, sell_signature) VALUES ('sent', 'mint', 'wallet', 'buy2', 'submitted', 'signature')").run();
      db.close();
      const wallets = createWalletStore(testConfig({ DATA_DIR: dir }));
      expect(wallets.list()).toEqual([]);
      const sells = createSellStore(dir);
      expect(sells.list().map(job => job.state)).toEqual(['submitted', 'cancelled']);
      expect(sells.list()[0].cancelAfterConfirmation).toBe(1);
      sells.confirmStep(sells.list()[0].id);
      expect(sells.list()[0].state).toBe('cancelled');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('derives deterministic wallets, appends positions, and stores no seed phrase', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-wallet-test-'));
    try {
      const store = createWalletStore(testConfig({ DATA_DIR: dir }));
      expect(store.list()).toEqual([]);
      const keys = store.generate(6);
      expect(store.list()).toHaveLength(6);
      expect(keys[0]).toBe(deriveWalletKeypair(testConfig().WALLET_SEED_PHRASE, 0).publicKey.toBase58());
      expect(new Set(keys).size).toBe(6);
      expect((store as any).move).toBeUndefined();
      expect((store as any).remove).toBeUndefined();
      store.setSell(1, 60, 4);
      store.setSellHold(1, 300);
      expect(store.list()[0]).toMatchObject({ sellStartDelaySeconds: 300, sellDurationSeconds: 60, sellCount: 4, sellEnabled: true });
      expect(store.snapshot().wallets[0].sellStartDelaySeconds).toBe(300);
      expect(() => store.setSellHold(1, -1)).toThrow();
      expect(() => store.setSellHold(1, 1.5)).toThrow();
      store.setBuyDelay(1, 30);
      expect(store.snapshot().wallets[0].buyDelaySeconds).toBe(30);
      expect(() => store.setBuyDelay(1, -1)).toThrow();
      expect(() => store.setBuyDelay(1, 1.5)).toThrow();
      expect(() => store.setSell(1, -1, 4)).toThrow();
      expect(() => store.setSell(1, 1, 4)).toThrow();
      store.setSell(2, 15, 1);
      expect(store.list()[1]).toMatchObject({ sellDurationSeconds: 15, sellCount: 1, sellEnabled: true });
      store.setSell(1, 60, 2);
      expect(store.list()[0].sellCount).toBe(2);
      expect(() => store.setSell(1, 60, 0)).toThrow();
      expect(() => store.setSell(1, 60, 101)).toThrow();
      store.clearSell(1);
      expect(store.list()[0]).toMatchObject({ sellEnabled: false, sellStartDelaySeconds: 0 });
      store.setAmount(2, 0);
      expect(store.snapshot().wallets[1].amountSol).toBe(0);
      const more = store.generate(1);
      expect(more).toHaveLength(1);
      expect(store.list().map(item => item.position)).toEqual([1, 2, 3, 4, 5, 6, 7]);
      store.setMode('bundle');
      store.setTip(0.04);
      store.setComputeLimit(2, 600_000);
      store.setComputePrice(2, 5_000);
      expect(createWalletStore(testConfig({ DATA_DIR: dir })).settings()).toEqual({ mode: 'bundle', jitoTipSol: 0.04 });
      expect(store.snapshot().wallets[1]).toMatchObject({ computeLimit: 600_000, computePrice: 5_000 });
      expect(store.snapshot().wallets[0]).toMatchObject({ computeLimit: 0, computePrice: 0 });
      expect(() => store.setComputeLimit(2, 1_400_001)).toThrow();
      expect(() => store.setComputePrice(2, -1)).toThrow();
      const dbBytes = fs.readFileSync(path.join(dir, 'deployer.sqlite'));
      expect(dbBytes.includes(Buffer.from(testConfig().WALLET_SEED_PHRASE))).toBe(false);
      expect(store.snapshot().wallets.map(wallet => wallet.publicKey)).toEqual([...keys, ...more]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
