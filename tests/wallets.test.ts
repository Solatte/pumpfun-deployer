import { describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWalletStore } from '../src/wallets.js';
import { testConfig } from './test-helpers.js';

describe('wallet configuration', () => {
  it('starts empty, encrypts keys, and maintains wallet order', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-wallet-test-'));
    try {
      const store = createWalletStore(testConfig({ DATA_DIR: dir }));
      expect(store.list()).toEqual([]);
      const keys = Array.from({ length: 4 }, () => Keypair.generate());
      keys.forEach((key, i) => store.add(bs58.encode(key.secretKey), i === 2 ? 0 : i + 0.1));
      expect(store.list()).toHaveLength(4);
      expect(() => store.add(bs58.encode(Keypair.generate().secretKey), 1)).toThrow('Maximum four wallets');
      expect(() => store.add(bs58.encode(keys[0].secretKey), 1)).toThrow();
      store.move(2, 1);
      expect(store.snapshot().wallets[0].publicKey).toBe(keys[1].publicKey.toBase58());
      store.setSell(1, 15, 50, 90, 4);
      expect(store.list()[0]).toMatchObject({ sellHoldSeconds: 15, sellPercent: 50, sellDurationSeconds: 90, sellCount: 4 });
      store.setBuyDelay(1, 30);
      expect(store.snapshot().wallets[0].buyDelaySeconds).toBe(30);
      expect(() => store.setBuyDelay(1, -1)).toThrow();
      expect(() => store.setBuyDelay(1, 1.5)).toThrow();
      expect(() => store.setSell(1, -1, 50)).toThrow();
      expect(() => store.setSell(1, 1, 101)).toThrow();
      expect(() => store.setSell(1, 1, 50, 1, 4)).toThrow();
      expect(() => store.setSell(1, 1, 50, 30, 0)).toThrow();
      expect(() => store.setSell(1, 1, 50, 30, 101)).toThrow();
      store.setAmount(2, 0);
      expect(store.snapshot().wallets[1].amountSol).toBe(0);
      store.remove(4);
      expect(store.list().map(item => item.position)).toEqual([1, 2, 3]);
      store.setMode('bundle');
      store.setTip(0.04);
      expect(createWalletStore(testConfig({ DATA_DIR: dir })).settings()).toEqual({ mode: 'bundle', jitoTipSol: 0.04 });
      const dbBytes = fs.readFileSync(path.join(dir, 'deployer.sqlite'));
      expect(dbBytes.includes(keys[0].secretKey)).toBe(false);
      expect(dbBytes.includes(Buffer.from(bs58.encode(keys[0].secretKey)))).toBe(false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
