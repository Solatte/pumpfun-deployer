import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createIdempotencyStore, readBundleSubmission } from '../src/idempotency.js';

describe('submission persistence', () => {
  it('retains identifiers across restarts and preserves legacy unresolved rows', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-submission-test-'));
    try {
      const first = createIdempotencyStore(dir);
      first.reserveSubmission({ key: 'new', requestHash: 'hash', mint: 'mint', signatures: ['create', 'buy'], metadataUri: 'uri', buyAmountSol: 0.1 }, [{ walletPublicKey: 'wallet', buySignature: 'buy', sellPercent: 50 }]);
      first.setBundleId('new', 'bundle-id');
      const second = createIdempotencyStore(dir);
      expect(second.getSubmission('new')).toMatchObject({ mint: 'mint', signatures: ['create', 'buy'], bundleId: 'bundle-id' });
      expect(readBundleSubmission(dir, 'new')).toMatchObject({ mint: 'mint', signatures: ['create', 'buy'] });
      const db = new Database(path.join(dir, 'deployer.sqlite'));
      expect(db.prepare('SELECT buy_signature, sell_strategy FROM sell_jobs WHERE idempotency_key = ?').get('new:mint')).toMatchObject({ buy_signature: 'buy', sell_strategy: 2 });
      db.prepare('INSERT INTO uncertain_submission (key, request_hash, created_at) VALUES (?, ?, ?)').run('legacy', 'old-hash', new Date().toISOString());
      expect(second.getSubmission('legacy')).toMatchObject({ mint: '', signatures: [] });
      db.close();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('upgrades an existing sell table before an immediate creator buy is reserved', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-sell-strategy-migration-'));
    try {
      const db = new Database(path.join(dir, 'deployer.sqlite'));
      db.exec("CREATE TABLE sell_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, idempotency_key TEXT NOT NULL, mint TEXT NOT NULL, wallet_public_key TEXT NOT NULL, buy_signature TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'awaiting_buy', UNIQUE(idempotency_key, wallet_public_key))");
      db.prepare("INSERT INTO sell_jobs (idempotency_key, mint, wallet_public_key, buy_signature) VALUES ('old', 'old-mint', 'old-wallet', 'old-buy')").run();
      db.close();
      const store = createIdempotencyStore(dir);
      store.reserveSubmission({ key: 'new', requestHash: 'hash', mint: 'new-mint', signatures: ['create'], metadataUri: 'uri', buyAmountSol: 0.49 }, [{ walletPublicKey: 'creator', buySignature: 'create', sellPercent: 100 }]);
      const check = new Database(path.join(dir, 'deployer.sqlite'));
      expect(check.prepare('SELECT idempotency_key, sell_strategy FROM sell_jobs ORDER BY id').all()).toEqual([
        { idempotency_key: 'old', sell_strategy: 1 },
        { idempotency_key: 'new:new-mint', sell_strategy: 2 }
      ]);
      check.close();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('keeps a reused request key from colliding with an older sell job for the same wallet', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pump-sell-key-reuse-'));
    try {
      const store = createIdempotencyStore(dir);
      const db = new Database(path.join(dir, 'deployer.sqlite'));
      db.prepare('INSERT INTO sell_jobs (idempotency_key, mint, wallet_public_key, buy_signature) VALUES (?, ?, ?, ?)').run('reused', 'old-mint', 'wallet', 'old-buy');
      db.close();
      store.reserveSubmission({ key: 'reused', requestHash: 'new-hash', mint: 'new-mint', signatures: ['new-create-buy'], metadataUri: 'uri', buyAmountSol: 0.1 }, [{ walletPublicKey: 'wallet', buySignature: 'new-create-buy', sellPercent: 100 }]);
      const check = new Database(path.join(dir, 'deployer.sqlite'));
      expect(check.prepare('SELECT idempotency_key, mint, buy_signature FROM sell_jobs ORDER BY id').all()).toEqual([
        { idempotency_key: 'reused', mint: 'old-mint', buy_signature: 'old-buy' },
        { idempotency_key: 'reused:new-mint', mint: 'new-mint', buy_signature: 'new-create-buy' }
      ]);
      check.close();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
