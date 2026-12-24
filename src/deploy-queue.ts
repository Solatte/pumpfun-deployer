import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import type { Config } from './config.js';
import { DeploymentConfigurationError, requestHash } from './deploy.js';
import { decodeImage } from './image.js';
import type { IdempotencyStore } from './idempotency.js';
import type { DeployRequest, DeployResult } from './types.js';
import { BundleSimulationError, type SolanaClient } from './solana.js';

type State = 'queued' | 'running' | 'confirmed' | 'inconclusive' | 'failed' | 'archived';
type Row = {
  id: number; idempotency_key: string; request_hash: string; request_json: string;
  image_blob: Buffer | null; image_mime: string; state: State; queue_order: number;
  next_attempt_at: number; attempts: number; error: string | null; result_json: string | null;
  created_at: number; updated_at: number;
};
export type DeployJob = {
  jobId: number; idempotencyKey: string; state: State; attempts: number;
  nextAttemptAt: string | null; error: string | null; result: DeployResult | null;
  createdAt: string; updatedAt: string;
};

function visible(row: Row): DeployJob {
  return {
    jobId: row.id, idempotencyKey: row.idempotency_key, state: row.state,
    attempts: row.attempts, nextAttemptAt: row.state === 'queued' ? new Date(row.next_attempt_at).toISOString() : null,
    error: row.error, result: row.result_json ? JSON.parse(row.result_json) as DeployResult : null,
    createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString()
  };
}

export function createDeployQueueStore(dataDir: string) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const databasePath = path.join(dataDir, 'deployer.sqlite');
  const db = new Database(databasePath);
  fs.chmodSync(databasePath, 0o600);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.exec(`CREATE TABLE IF NOT EXISTS deploy_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, idempotency_key TEXT NOT NULL UNIQUE,
    request_hash TEXT NOT NULL, request_json TEXT NOT NULL, image_blob BLOB,
    image_mime TEXT NOT NULL, state TEXT NOT NULL, queue_order INTEGER NOT NULL,
    next_attempt_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT, result_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS deploy_queue_control (
    id INTEGER PRIMARY KEY CHECK (id = 1), active_job_id INTEGER,
    claim_token TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
    next_launch_at INTEGER NOT NULL DEFAULT 0
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS deploy_job_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, job_id INTEGER NOT NULL,
    at INTEGER NOT NULL, state TEXT NOT NULL, step TEXT NOT NULL, data_json TEXT NOT NULL
  )`);
  db.prepare('INSERT OR IGNORE INTO deploy_queue_control (id) VALUES (1)').run();
  const rowById = db.prepare('SELECT * FROM deploy_jobs WHERE id = ?');
  const rowByKey = db.prepare('SELECT * FROM deploy_jobs WHERE idempotency_key = ?');
  const order = () => (db.prepare('SELECT COALESCE(MAX(queue_order), 0) + 1 AS value FROM deploy_jobs').get() as { value: number }).value;
  const event = (id: number, state: State, step: string, data: Record<string, unknown> = {}) =>
    db.prepare('INSERT INTO deploy_job_events (job_id, at, state, step, data_json) VALUES (?, ?, ?, ?, ?)').run(id, Date.now(), state, step, JSON.stringify(data));

  return {
    enqueue(key: string, request: DeployRequest, config: Config): DeployJob {
      const hash = requestHash(request);
      const image = decodeImage(request.imageBase64, request.imageMimeType, config);
      const { imageBase64: _imageBase64, ...fields } = request;
      return db.transaction(() => {
        const existing = rowByKey.get(key) as Row | undefined;
        if (existing) {
          if (existing.request_hash !== hash) throw new Error('Idempotency-Key was already used with a different request');
          return visible(existing);
        }
        for (const table of ['idempotency', 'uncertain_submission']) {
          if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) continue;
          if (db.prepare(`SELECT 1 FROM ${table} WHERE key = ?`).get(key)) throw new Error('Idempotency-Key has an existing deployment; inspect the saved submission');
        }
        const now = Date.now();
        const info = db.prepare(`INSERT INTO deploy_jobs
          (idempotency_key, request_hash, request_json, image_blob, image_mime, state, queue_order, next_attempt_at, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`)
          .run(key, hash, JSON.stringify(fields), image.buffer, image.mimeType, order(), now, now, now);
        event(Number(info.lastInsertRowid), 'queued', 'request accepted', { name: request.name, symbol: request.symbol });
        return visible(rowById.get(info.lastInsertRowid) as Row);
      })();
    },
    get(id: number): DeployJob | undefined {
      const row = rowById.get(id) as Row | undefined;
      return row ? visible(row) : undefined;
    },
    confirmedMints(since: number): string[] { return (db.prepare("SELECT result_json FROM deploy_jobs WHERE state='confirmed' AND result_json IS NOT NULL AND updated_at>=?").all(since) as { result_json: string }[]).flatMap(row => { try { const mint=(JSON.parse(row.result_json) as DeployResult).mint; return mint ? [mint] : []; } catch { return []; } }); },
    getByKey(key: string): DeployJob | undefined {
      const row = rowByKey.get(key) as Row | undefined;
      return row ? visible(row) : undefined;
    },
    events(id: number) {
      return (db.prepare('SELECT at, state, step, data_json FROM deploy_job_events WHERE job_id = ? ORDER BY id').all(id) as { at: number; state: State; step: string; data_json: string }[])
        .map(row => ({ at: new Date(row.at).toISOString(), state: row.state, step: row.step, data: JSON.parse(row.data_json) as Record<string, unknown> }));
    },
    progress(id: number, token: string, step: string, data: Record<string, unknown> = {}) {
      if (!this.owns(id, token)) throw new Error('Deployment queue claim expired');
      event(id, 'running', step, data);
    },
    archive(jobs: { id: number; key: string; state: 'failed' | 'inconclusive' }[]): void {
      db.transaction(() => {
        const ids = new Set<number>();
        const keys = new Set<string>();
        const active = db.prepare('SELECT active_job_id FROM deploy_queue_control WHERE id = 1').get() as { active_job_id: number | null };
        for (const job of jobs) {
          if (ids.has(job.id) || keys.has(job.key)) throw new Error('Duplicate archive job');
          ids.add(job.id);
          keys.add(job.key);
          const row = rowById.get(job.id) as Row | undefined;
          if (!row || row.idempotency_key !== job.key || row.state !== job.state) throw new Error(`Archive job ${job.id} does not match its expected key and state`);
          if (job.state === 'inconclusive') {
            const submission = db.prepare('SELECT mint, signatures_json FROM uncertain_submission WHERE key = ?').get(job.key) as { mint: string | null; signatures_json: string | null } | undefined;
            if (!submission?.mint || !submission.signatures_json) throw new Error(`Archive job ${job.id} has no saved submission`);
          }
        }
        const now = Date.now();
        for (const job of jobs) {
          db.prepare("UPDATE deploy_jobs SET state = 'archived', image_blob = NULL, updated_at = ? WHERE id = ?").run(now, job.id);
          event(job.id, 'archived', 'archived');
        }
        if (active.active_job_id !== null && ids.has(active.active_job_id)) {
          db.prepare('UPDATE deploy_queue_control SET active_job_id = NULL, claim_token = NULL, lease_until = 0 WHERE id = 1').run();
        }
      })();
    },
    loadRequest(id: number): { key: string; hash: string; request: DeployRequest } {
      const row = rowById.get(id) as Row | undefined;
      if (!row?.image_blob) throw new Error('Queued deployment image is unavailable');
      return {
        key: row.idempotency_key, hash: row.request_hash,
        request: { ...JSON.parse(row.request_json) as Omit<DeployRequest, 'imageBase64'>,
          imageBase64: `data:${row.image_mime};base64,${row.image_blob.toString('base64')}` }
      };
    },
    claim(now: number, intervalMs: number, leaseMs = 120_000): { id: number; token: string } | undefined {
      return db.transaction(() => {
        const control = db.prepare('SELECT * FROM deploy_queue_control WHERE id = 1').get() as { active_job_id: number | null; lease_until: number; next_launch_at: number };
        if (control.active_job_id !== null) {
          if (control.lease_until > now) return undefined;
          const abandoned = rowById.get(control.active_job_id) as Row | undefined;
          const hasSubmission = abandoned && db.prepare('SELECT 1 FROM uncertain_submission WHERE key = ?').get(abandoned.idempotency_key);
          if (abandoned?.state === 'running') {
            if (hasSubmission) {
              db.prepare("UPDATE deploy_jobs SET state = 'inconclusive', image_blob = NULL, error = 'Worker stopped after signing; inspect saved submission', updated_at = ? WHERE id = ?").run(now, abandoned.id);
              event(abandoned.id, 'inconclusive', 'claim expired after signing');
              db.prepare('UPDATE deploy_queue_control SET next_launch_at = MAX(next_launch_at, ?) WHERE id = 1').run(now + intervalMs);
            } else {
              db.prepare("UPDATE deploy_jobs SET state = 'queued', queue_order = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?").run(order(), now, now, abandoned.id);
              event(abandoned.id, 'queued', 'claim expired before signing');
            }
          }
          db.prepare('UPDATE deploy_queue_control SET active_job_id = NULL, claim_token = NULL, lease_until = 0 WHERE id = 1').run();
        }
        const gate = db.prepare('SELECT next_launch_at FROM deploy_queue_control WHERE id = 1').get() as { next_launch_at: number };
        if (now < gate.next_launch_at) return undefined;
        const row = db.prepare("SELECT id FROM deploy_jobs WHERE state = 'queued' AND next_attempt_at <= ? ORDER BY queue_order LIMIT 1").get(now) as { id: number } | undefined;
        if (!row) return undefined;
        const token = randomUUID();
        db.prepare("UPDATE deploy_jobs SET state = 'running', attempts = attempts + 1, updated_at = ? WHERE id = ?").run(now, row.id);
        event(row.id, 'running', 'worker claimed job');
        db.prepare('UPDATE deploy_queue_control SET active_job_id = ?, claim_token = ?, lease_until = ? WHERE id = 1').run(row.id, token, now + leaseMs);
        return { id: row.id, token };
      })();
    },
    owns(id: number, token: string): boolean {
      return !!db.prepare('SELECT 1 FROM deploy_queue_control WHERE id = 1 AND active_job_id = ? AND claim_token = ? AND lease_until > ?').get(id, token, Date.now());
    },
    heartbeat(id: number, token: string, leaseMs = 120_000): void {
      db.prepare('UPDATE deploy_queue_control SET lease_until = ? WHERE id = 1 AND active_job_id = ? AND claim_token = ?').run(Date.now() + leaseMs, id, token);
    },
    finish(id: number, token: string, state: 'confirmed' | 'inconclusive' | 'failed', intervalMs: number, result?: DeployResult, error?: string, submitted = false): boolean {
      return db.transaction(() => {
        if (!this.owns(id, token)) return false;
        const now = Date.now();
        db.prepare('UPDATE deploy_jobs SET state = ?, image_blob = NULL, result_json = ?, error = ?, updated_at = ? WHERE id = ?')
          .run(state, result ? JSON.stringify(result) : null, error ?? null, now, id);
        event(id, state, 'worker finished', { ...(error ? { error } : {}), ...(result ? { mint: result.mint, signature: result.signature } : {}) });
        db.prepare('UPDATE deploy_queue_control SET active_job_id = NULL, claim_token = NULL, lease_until = 0, next_launch_at = CASE WHEN ? THEN ? ELSE next_launch_at END WHERE id = 1')
          .run(submitted ? 1 : 0, now + intervalMs);
        return true;
      })();
    },
    retry(id: number, token: string, error: string, delayMs: number): boolean {
      return db.transaction(() => {
        if (!this.owns(id, token)) return false;
        const now = Date.now();
        db.prepare("UPDATE deploy_jobs SET state = 'queued', queue_order = ?, next_attempt_at = ?, error = ?, updated_at = ? WHERE id = ?")
          .run(order(), now + delayMs, error, now, id);
        event(id, 'queued', 'retry scheduled', { error, nextAttemptAt: new Date(now + delayMs).toISOString() });
        db.prepare('UPDATE deploy_queue_control SET active_job_id = NULL, claim_token = NULL, lease_until = 0 WHERE id = 1').run();
        return true;
      })();
    },
    inconclusive(): { id: number; key: string; hash: string }[] {
      return db.prepare("SELECT id, idempotency_key AS key, request_hash AS hash FROM deploy_jobs WHERE state = 'inconclusive' ORDER BY updated_at LIMIT 10").all() as { id: number; key: string; hash: string }[];
    },
    reconcile(id: number, result: DeployResult): void {
      db.transaction(() => {
        const updated = db.prepare("UPDATE deploy_jobs SET state = 'confirmed', result_json = ?, error = NULL, updated_at = ? WHERE id = ? AND state = 'inconclusive'").run(JSON.stringify(result), Date.now(), id);
        if (updated.changes) event(id, 'confirmed', 'on-chain reconciliation confirmed', { mint: result.mint, signature: result.signature });
      })();
    }
  };
}

export type DeployQueueStore = ReturnType<typeof createDeployQueueStore>;

export function createDeployQueueWorker(config: Config, store: DeployQueueStore,
  deployer: { deploy(key: string, request: DeployRequest, hash?: string, assertClaim?: () => void, progress?: (step: string, data?: Record<string, unknown>) => void): Promise<DeployResult> },
  idempotency: Pick<IdempotencyStore, 'getSubmission' | 'get' | 'save'>,
  _solana: Pick<SolanaClient, 'checkBundle'>) {
  let running = false;
  const intervalMs = config.DEPLOY_INTERVAL_SECONDS * 1000;
  async function tick() {
    if (running) return;
    running = true;
    try {
      const claimed = store.claim(Date.now(), intervalMs);
      if (claimed) {
        const heartbeat = setInterval(() => store.heartbeat(claimed.id, claimed.token), 10_000);
        try {
          const { key, hash, request } = store.loadRequest(claimed.id);
          const result = await deployer.deploy(key, request, hash, () => {
            if (!store.owns(claimed.id, claimed.token)) throw new Error('Deployment queue claim expired');
          }, (step, data) => store.progress(claimed.id, claimed.token, step, data));
          store.finish(claimed.id, claimed.token, 'confirmed', intervalMs, result, undefined, true);
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Deployment failed';
          const job = store.get(claimed.id)!;
          const submission = idempotency.getSubmission(job.idempotencyKey);
          if (submission) {
            store.finish(claimed.id, claimed.token, 'inconclusive', intervalMs, undefined, message, true);
          } else if (error instanceof BundleSimulationError || error instanceof DeploymentConfigurationError || job.attempts >= 5 || message === 'Deployment queue claim expired') {
            store.finish(claimed.id, claimed.token, 'failed', intervalMs, undefined, message);
          } else {
            store.retry(claimed.id, claimed.token, message, Math.min(120_000, 5_000 * 2 ** (job.attempts - 1)));
          }
        } finally { clearInterval(heartbeat); }
      }
    } catch (error) {
      if (!(error instanceof Error && error.message.includes('database is locked'))) {
        console.error('Deployment queue check failed', error instanceof Error ? error.message : 'Unknown error');
      }
    } finally { running = false; }
  }
  return { tick, start() { void tick(); const timer = setInterval(() => { void tick(); }, 1000); return () => clearInterval(timer); } };
}
