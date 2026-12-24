import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createDeployQueueStore, createDeployQueueWorker } from '../src/deploy-queue.js';
import { createIdempotencyStore } from '../src/idempotency.js';
import { BundleSimulationError } from '../src/solana.js';
import { testConfig } from './test-helpers.js';

const payload = (name: string) => ({ name, symbol: name.toUpperCase(), imageBase64: 'data:image/png;base64,aGVsbG8=', description: '' });
const directory = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pump-deploy-queue-'));

describe('deployment queue', () => {
  it('fails a job immediately when bundle simulation errors', async () => {
    const dir = directory();
    try {
      const config = testConfig({ DATA_DIR: dir });
      const idempotency = createIdempotencyStore(dir);
      const store = createDeployQueueStore(dir);
      store.enqueue('simulation-error', payload('Error'), config);
      const deploy = vi.fn(async () => { throw new BundleSimulationError('Bundle simulation transaction 1 failed'); });
      const worker = createDeployQueueWorker(config, store, { deploy }, idempotency, { checkBundle: vi.fn() });
      await worker.tick();
      expect(store.get(1)).toMatchObject({ state: 'failed', attempts: 1, error: 'Bundle simulation transaction 1 failed' });
      expect(store.events(1).map(event => [event.state, event.step])).toEqual([
        ['queued', 'request accepted'], ['running', 'worker claimed job'], ['failed', 'worker finished']
      ]);
      expect(idempotency.getSubmission('simulation-error')).toBeUndefined();
      await worker.tick();
      expect(deploy).toHaveBeenCalledOnce();
      expect(store.enqueue('simulation-error', payload('Error'), config).state).toBe('failed');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('records progress while retaining the job state', async () => {
    const dir = directory();
    try {
      const config = testConfig({ DATA_DIR: dir });
      const idempotency = createIdempotencyStore(dir);
      const store = createDeployQueueStore(dir);
      store.enqueue('progress', payload('Progress'), config);
      const deploy = vi.fn(async (_key: string, _request: unknown, _hash: unknown, _claim: unknown, progress?: (step: string, data?: Record<string, unknown>) => void) => {
        progress?.('simulating bundle', { transactionCount: 3 });
        return { mint: 'mint', signature: 'sig', metadataUri: 'uri', tokenUrl: 'url', buyAmountSol: 0, idempotencyKey: 'progress' };
      });
      await createDeployQueueWorker(config, store, { deploy }, idempotency, { checkBundle: vi.fn() }).tick();
      expect(store.events(1).map(event => [event.state, event.step, event.data])).toEqual([
        ['queued', 'request accepted', { name: 'Progress', symbol: 'PROGRESS' }],
        ['running', 'worker claimed job', {}],
        ['running', 'simulating bundle', { transactionCount: 3 }],
        ['confirmed', 'worker finished', { mint: 'mint', signature: 'sig' }]
      ]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('archives terminal jobs without retrying, reconciling, or releasing their keys', async () => {
    const dir = directory();
    try {
      const config = testConfig({ DATA_DIR: dir });
      const idempotency = createIdempotencyStore(dir);
      const store = createDeployQueueStore(dir);
      const failed = store.enqueue('failed-old', payload('Failed'), config);
      const unresolved = store.enqueue('unresolved-old', payload('Unresolved'), config);
      const claimFailed = store.claim(Date.now(), 0)!;
      store.finish(claimFailed.id, claimFailed.token, 'failed', 0, undefined, 'rate limited');
      const claimUnresolved = store.claim(Date.now(), 0)!;
      idempotency.reserveSubmission({ key: 'unresolved-old', requestHash: 'hash', mint: 'mint', signatures: ['signature'], metadataUri: 'uri', buyAmountSol: 0 });
      store.finish(claimUnresolved.id, claimUnresolved.token, 'inconclusive', 0, undefined, 'unresolved');
      expect(() => store.archive([{ id: failed.jobId, key: 'wrong', state: 'failed' }, { id: unresolved.jobId, key: 'unresolved-old', state: 'inconclusive' }])).toThrow();
      expect(store.get(failed.jobId)?.state).toBe('failed');
      store.archive([{ id: failed.jobId, key: 'failed-old', state: 'failed' }, { id: unresolved.jobId, key: 'unresolved-old', state: 'inconclusive' }]);
      expect(store.get(failed.jobId)?.state).toBe('archived');
      expect(store.get(unresolved.jobId)?.state).toBe('archived');
      expect(store.inconclusive()).toEqual([]);
      expect(store.claim(Date.now(), 0)).toBeUndefined();
      expect(idempotency.getSubmission('unresolved-old')?.signatures).toEqual(['signature']);
      expect(store.enqueue('failed-old', payload('Failed'), config).state).toBe('archived');
      const checkBundle = vi.fn();
      await createDeployQueueWorker(config, store, { deploy: vi.fn() }, idempotency, { checkBundle }).tick();
      expect(checkBundle).not.toHaveBeenCalled();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('defaults to 120 seconds and accepts authenticated requests without launching', async () => {
    const dir = directory();
    try {
      const config = testConfig({ DATA_DIR: dir });
      expect(loadConfig({ AUTHORIZATION_KEY: config.AUTHORIZATION_KEY, WALLET_ENCRYPTION_KEY: config.WALLET_ENCRYPTION_KEY, WALLET_SEED_PHRASE: config.WALLET_SEED_PHRASE, RPC_URL: config.RPC_URL, PINATA_JWT: config.PINATA_JWT }).DEPLOY_INTERVAL_SECONDS).toBe(120);
      const app = createApp(config, false);
      const headers = { Authorization: `Bearer ${config.AUTHORIZATION_KEY}`, 'Idempotency-Key': 'alpha' };
      const unauthorized = await request(app).post('/api/deploy').set('Idempotency-Key', 'alpha').send(payload('Alpha'));
      expect(unauthorized.status).toBe(401);
      const first = await request(app).post('/api/deploy').set(headers).send(payload('Alpha'));
      expect(first.status).toBe(202);
      expect(first.body).toMatchObject({ jobId: 1, state: 'queued', idempotencyKey: 'alpha' });
      expect(JSON.stringify(first.body)).not.toContain('aGVsbG8=');
      const same = await request(app).post('/api/deploy').set(headers).send(payload('Alpha'));
      expect(same.body.jobId).toBe(1);
      const conflict = await request(app).post('/api/deploy').set(headers).send(payload('Other'));
      expect(conflict.status).toBe(409);
      const status = await request(app).get('/api/deploy/1').set('Authorization', headers.Authorization);
      expect(status.body).toMatchObject({ jobId: 1, state: 'queued' });
      expect((await request(app).get('/api/deploy/1')).status).toBe(401);
      expect((await request(app).get('/api/deploy/999').set('Authorization', headers.Authorization)).status).toBe(404);
      const db = new Database(path.join(dir, 'deployer.sqlite'), { readonly: true });
      const row = db.prepare('SELECT request_json, image_blob FROM deploy_jobs WHERE id = 1').get() as { request_json: string; image_blob: Buffer };
      expect(row.request_json).not.toContain('aGVsbG8=');
      expect(row.image_blob.toString()).toBe('hello');
      db.close();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('gives retry attempts a new FIFO position and enforces spacing after a submitted outcome', () => {
    const dir = directory();
    try {
      createIdempotencyStore(dir);
      const config = testConfig({ DATA_DIR: dir });
      const store = createDeployQueueStore(dir);
      const first = store.enqueue('first', payload('First'), config);
      const second = store.enqueue('second', payload('Second'), config);
      const now = Date.now();
      const a = store.claim(now, 120_000)!;
      expect(a.id).toBe(first.jobId);
      expect(createDeployQueueStore(dir).claim(now, 120_000)).toBeUndefined();
      expect(store.retry(a.id, a.token, 'Pinata unavailable', 5000)).toBe(true);
      const b = store.claim(now, 120_000)!;
      expect(b.id).toBe(second.jobId);
      expect(store.finish(b.id, b.token, 'confirmed', 120_000, { mint: 'mint', signature: 'sig', metadataUri: 'uri', tokenUrl: 'url', buyAmountSol: 0, idempotencyKey: 'second' }, undefined, true)).toBe(true);
      expect(store.claim(now + 119_000, 120_000)).toBeUndefined();
      expect(store.claim(Date.now() + 120_001, 120_000)?.id).toBe(first.jobId);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('recovers an abandoned unsigned launch and blocks rebuilding a saved submission', () => {
    const dir = directory();
    try {
      const idempotency = createIdempotencyStore(dir);
      const config = testConfig({ DATA_DIR: dir });
      const first = createDeployQueueStore(dir);
      first.enqueue('unsigned', payload('Unsigned'), config);
      const claimed = first.claim(Date.now(), 120_000)!;
      const restarted = createDeployQueueStore(dir);
      const recovered = restarted.claim(Date.now() + 120_001, 120_000)!;
      expect(recovered.id).toBe(claimed.id);
      restarted.finish(recovered.id, recovered.token, 'failed', 120_000, undefined, 'mock stop');
      const signed = restarted.enqueue('signed', payload('Signed'), config);
      const active = restarted.claim(Date.now() + 120_001, 120_000)!;
      expect(active.id).toBe(signed.jobId);
      idempotency.reserveSubmission({ key: 'signed', requestHash: 'hash', mint: 'mint', signatures: ['signature'], metadataUri: 'uri', buyAmountSol: 0 });
      restarted.enqueue('later', payload('Later'), config);
      expect(restarted.claim(Date.now() + 240_002, 120_000)).toBeUndefined();
      expect(restarted.get(signed.jobId)?.state).toBe('inconclusive');
      expect(restarted.claim(Date.now() + 360_003, 120_000)?.id).toBe(3);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('moves pre-submission worker failures behind other launches without immediate retry', async () => {
    const dir = directory();
    try {
      const config = testConfig({ DATA_DIR: dir });
      const idempotency = createIdempotencyStore(dir);
      const store = createDeployQueueStore(dir);
      store.enqueue('first', payload('First'), config);
      store.enqueue('second', payload('Second'), config);
      const deploy = vi.fn(async (key: string) => {
        if (key === 'first') throw new Error('temporary upload failure');
        return { mint: 'mint', signature: 'sig', metadataUri: 'uri', tokenUrl: 'url', buyAmountSol: 0, idempotencyKey: key };
      });
      const worker = createDeployQueueWorker(config, store, { deploy }, idempotency, { checkBundle: vi.fn() });
      await worker.tick();
      expect(store.get(1)).toMatchObject({ state: 'queued', attempts: 1 });
      expect(deploy).toHaveBeenCalledTimes(1);
      await worker.tick();
      expect(deploy.mock.calls.map(call => call[0])).toEqual(['first', 'second']);
      expect(store.get(2)?.state).toBe('confirmed');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps an inconclusive signature and releases the next launch after the configured gap', async () => {
    const dir = directory();
    try {
      const config = testConfig({ DATA_DIR: dir, DEPLOY_INTERVAL_SECONDS: 2 });
      const idempotency = createIdempotencyStore(dir);
      const store = createDeployQueueStore(dir);
      store.enqueue('uncertain', payload('Uncertain'), config);
      store.enqueue('next', payload('Next'), config);
      const deploy = vi.fn(async (key: string) => {
        if (key === 'uncertain') {
          idempotency.reserveSubmission({ key, requestHash: 'hash', mint: 'mint', signatures: ['signed-create'], metadataUri: 'uri', buyAmountSol: 0 });
          throw new Error('RPC confirmation timed out');
        }
        return { mint: 'other-mint', signature: 'other-sig', metadataUri: 'uri', tokenUrl: 'url', buyAmountSol: 0, idempotencyKey: key };
      });
      const checkBundle = vi.fn(async () => 'confirmed' as const);
      const worker = createDeployQueueWorker(config, store, { deploy }, idempotency, { checkBundle });
      await worker.tick();
      expect(store.get(1)).toMatchObject({ state: 'inconclusive', attempts: 1 });
      expect(idempotency.getSubmission('uncertain')?.signatures).toEqual(['signed-create']);
      await worker.tick();
      expect(checkBundle).not.toHaveBeenCalled();
      expect(store.get(1)?.state).toBe('inconclusive');
      expect(deploy).toHaveBeenCalledTimes(1);
      expect(store.claim(Date.now() + 2001, 2000)?.id).toBe(2);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
