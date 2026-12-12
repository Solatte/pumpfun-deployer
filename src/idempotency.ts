import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { DeployResult } from './types.js';

export type IdempotencyStore = {
  get(key: string): { requestHash: string; result: DeployResult } | undefined;
  save(key: string, requestHash: string, result: DeployResult): void;
};

export function createIdempotencyStore(dataDir: string): IdempotencyStore {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, 'idempotency.sqlite'));
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE IF NOT EXISTS idempotency (key TEXT PRIMARY KEY, request_hash TEXT NOT NULL, result_json TEXT NOT NULL, created_at TEXT NOT NULL)');
  const read = db.prepare('SELECT request_hash, result_json FROM idempotency WHERE key = ?');
  const write = db.prepare('INSERT INTO idempotency (key, request_hash, result_json, created_at) VALUES (?, ?, ?, ?)');
  return {
    get(key) {
      const row = read.get(key) as { request_hash: string; result_json: string } | undefined;
      return row ? { requestHash: row.request_hash, result: JSON.parse(row.result_json) as DeployResult } : undefined;
    },
    save(key, requestHash, result) {
      write.run(key, requestHash, JSON.stringify(result), new Date().toISOString());
    }
  };
}
