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
      expect((db.prepare('SELECT buy_signature FROM sell_jobs WHERE idempotency_key = ?').get('new') as { buy_signature: string }).buy_signature).toBe('buy');
      db.prepare('INSERT INTO uncertain_submission (key, request_hash, created_at) VALUES (?, ?, ?)').run('legacy', 'old-hash', new Date().toISOString());
      expect(second.getSubmission('legacy')).toMatchObject({ mint: '', signatures: [] });
      db.close();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
