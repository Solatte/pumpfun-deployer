import { describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWalletStore } from '../src/wallets.js';
import { createSellStore, SELL_JOBS_SCHEMA } from '../src/sells.js';
import Database from 'better-sqlite3';
import { testConfig } from './test-helpers.js';

describe('wallet configuration', () => {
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
      expect(wallets.list()[0]).toMatchObject({ sellEnabled: false });
      const sells = createSellStore(dir);
      expect(sells.list().map(job => job.state)).toEqual(['submitted', 'cancelled']);
      expect(sells.list()[0].cancelAfterConfirmation).toBe(1);
      sells.confirmStep(sells.list()[0].id);
      expect(sells.list()[0].state).toBe('cancelled');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('starts empty, encrypts keys, and maintains wallet order', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-wallet-test-'));
    try {
      const store = createWalletStore(testConfig({ DATA_DIR: dir }));
      expect(store.list()).toEqual([]);
      const keys = Array.from({ length: 6 }, () => Keypair.generate());
      keys.forEach((key, i) => store.add(bs58.encode(key.secretKey), i === 2 ? 0 : i + 0.1));
      expect(store.list()).toHaveLength(6);
      expect(() => store.add(bs58.encode(keys[0].secretKey), 1)).toThrow();
      store.move(2, 1);
      expect(store.snapshot().wallets[0].publicKey).toBe(keys[1].publicKey.toBase58());
      store.move(6, 2);
      expect(store.snapshot().wallets[1].publicKey).toBe(keys[5].publicKey.toBase58());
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
      store.remove(6);
      expect(store.list().map(item => item.position)).toEqual([1, 2, 3, 4, 5]);
      store.setMode('bundle');
      store.setTip(0.04);
      expect(createWalletStore(testConfig({ DATA_DIR: dir })).settings()).toEqual({ mode: 'bundle', jitoTipSol: 0.04 });
      const dbBytes = fs.readFileSync(path.join(dir, 'deployer.sqlite'));
      expect(dbBytes.includes(keys[0].secretKey)).toBe(false);
      expect(dbBytes.includes(Buffer.from(bs58.encode(keys[0].secretKey)))).toBe(false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
