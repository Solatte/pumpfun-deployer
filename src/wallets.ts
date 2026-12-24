import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import { mnemonicToSeedSync, validateMnemonic } from 'bip39';
import { derivePath } from 'ed25519-hd-key';
import type { Config } from './config.js';
import { createSellStore } from './sells.js';

export type LaunchWallet = { publicKey: string; keypair: Keypair; amountSol: number; computeLimit?: number; computePrice?: number; buyDelaySeconds: number; sellHoldSeconds: number; sellStartDelaySeconds: number; sellPercent: number; sellDurationSeconds: number; sellCount: number; sellEnabled: boolean };
export type LaunchSettings = { mode: 'single' | 'bundle'; jitoTipSol: number; wallets: LaunchWallet[] };

export function parseKeypair(secret: string): Keypair {
  try { return Keypair.fromSecretKey(bs58.decode(secret.trim())); }
  catch {
    try { return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(secret) as number[])); }
    catch { throw new Error('Invalid wallet private key'); }
  }
}

export function deriveWalletKeypair(mnemonic: string, index: number): Keypair {
  if (!validateMnemonic(mnemonic.trim())) throw new Error('WALLET_SEED_PHRASE must be a valid BIP-39 mnemonic');
  if (!Number.isSafeInteger(index) || index < 0 || index > 2_147_483_647) throw new Error('Invalid wallet derivation index');
  const seed = mnemonicToSeedSync(mnemonic.trim());
  const derived = derivePath(`m/44'/501'/${index}'/0'`, seed.toString('hex'));
  return Keypair.fromSeed(derived.key);
}

export function createWalletStore(config: Config) {
  if (!validateMnemonic(config.WALLET_SEED_PHRASE.trim())) throw new Error('WALLET_SEED_PHRASE must be a valid BIP-39 mnemonic');
  fs.mkdirSync(config.DATA_DIR, { recursive: true, mode: 0o700 });
  const db = new Database(path.join(config.DATA_DIR, 'deployer.sqlite'));
  fs.chmodSync(path.join(config.DATA_DIR, 'deployer.sqlite'), 0o600);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE IF NOT EXISTS launch_settings (id INTEGER PRIMARY KEY CHECK (id = 1), mode TEXT NOT NULL, jito_tip_sol REAL NOT NULL)');
  db.exec("INSERT OR IGNORE INTO launch_settings (id, mode, jito_tip_sol) VALUES (1, 'single', 0.0001)");
  db.exec('CREATE TABLE IF NOT EXISTS wallets (position INTEGER PRIMARY KEY, public_key TEXT NOT NULL UNIQUE, secret BLOB NOT NULL, amount_sol REAL NOT NULL)');
  if (!(db.pragma('table_info(wallets)') as { name: string }[]).some(column => column.name === 'derivation_index')) db.exec('ALTER TABLE wallets ADD COLUMN derivation_index INTEGER');
  db.exec('CREATE TABLE IF NOT EXISTS wallet_generation (id INTEGER PRIMARY KEY CHECK (id = 1), generated_count INTEGER NOT NULL)');
  db.exec('INSERT OR IGNORE INTO wallet_generation VALUES (1, 0)');
  db.exec('CREATE TABLE IF NOT EXISTS wallet_migration (id INTEGER PRIMARY KEY CHECK (id = 1), initialized INTEGER NOT NULL)');
  if (!db.prepare('SELECT 1 FROM wallet_migration WHERE id = 1').get()) {
    // Start the seed-derived wallet set cleanly while retaining deployment and trade history.
    db.exec('DELETE FROM wallets');
    db.prepare('INSERT INTO wallet_migration VALUES (1, 1)').run();
  }
  const walletColumns = db.pragma('table_info(wallets)') as { name: string }[];
  if (!walletColumns.some(column => column.name === 'compute_limit')) db.exec('ALTER TABLE wallets ADD COLUMN compute_limit INTEGER NOT NULL DEFAULT 0');
  if (!walletColumns.some(column => column.name === 'compute_price')) db.exec('ALTER TABLE wallets ADD COLUMN compute_price INTEGER NOT NULL DEFAULT 0');
  if (!walletColumns.some(column => column.name === 'sell_hold_seconds')) db.exec('ALTER TABLE wallets ADD COLUMN sell_hold_seconds INTEGER NOT NULL DEFAULT 0');
  if (!walletColumns.some(column => column.name === 'sell_start_delay_seconds')) db.exec('ALTER TABLE wallets ADD COLUMN sell_start_delay_seconds INTEGER NOT NULL DEFAULT 0');
  if (!walletColumns.some(column => column.name === 'sell_percent')) db.exec('ALTER TABLE wallets ADD COLUMN sell_percent REAL NOT NULL DEFAULT 0');
  if (!walletColumns.some(column => column.name === 'buy_delay_seconds')) db.exec('ALTER TABLE wallets ADD COLUMN buy_delay_seconds INTEGER NOT NULL DEFAULT 0');
  if (!walletColumns.some(column => column.name === 'sell_duration_seconds')) db.exec('ALTER TABLE wallets ADD COLUMN sell_duration_seconds INTEGER NOT NULL DEFAULT 0');
  if (!walletColumns.some(column => column.name === 'sell_count')) db.exec('ALTER TABLE wallets ADD COLUMN sell_count INTEGER NOT NULL DEFAULT 1');
  const upgradingSellRules = !walletColumns.some(column => column.name === 'sell_enabled');
  if (upgradingSellRules) {
    db.exec('ALTER TABLE wallets ADD COLUMN sell_enabled INTEGER NOT NULL DEFAULT 0');
    db.exec('UPDATE wallets SET sell_percent = 0, sell_hold_seconds = 0, sell_duration_seconds = 0, sell_count = 1');
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sell_jobs'").get()) {
      db.exec("UPDATE sell_jobs SET state = 'cancelled', error = 'Legacy sell rule disabled during migration' WHERE state IN ('awaiting_buy', 'scheduled', 'building')");
    }
  }
  const key = Buffer.from(config.WALLET_ENCRYPTION_KEY, 'hex');
  const encrypt = (plain: Uint8Array) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    return Buffer.concat([iv, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  };
  const decrypt = (blob: Buffer) => {
    const decipher = createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12));
    decipher.setAuthTag(blob.subarray(blob.length - 16));
    return Buffer.concat([decipher.update(blob.subarray(12, -16)), decipher.final()]);
  };
  type Row = { position: number; public_key: string; secret: Buffer; derivation_index: number | null; amount_sol: number; compute_limit: number; compute_price: number; buy_delay_seconds: number; sell_hold_seconds: number; sell_start_delay_seconds: number; sell_percent: number; sell_duration_seconds: number; sell_count: number; sell_enabled: number };
  const rows = () => db.prepare('SELECT position, public_key, secret, derivation_index, amount_sol, compute_limit, compute_price, buy_delay_seconds, sell_hold_seconds, sell_start_delay_seconds, sell_percent, sell_duration_seconds, sell_count, sell_enabled FROM wallets ORDER BY position').all() as Row[];
  const writeRows = db.transaction((items: Row[]) => {
    db.prepare('DELETE FROM wallets').run();
    const insert = db.prepare('INSERT INTO wallets (position, public_key, secret, amount_sol, compute_limit, compute_price, buy_delay_seconds, sell_hold_seconds, sell_start_delay_seconds, sell_percent, sell_duration_seconds, sell_count, sell_enabled) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    items.forEach((item, index) => insert.run(index + 1, item.public_key, item.secret, item.amount_sol, item.compute_limit, item.compute_price, item.buy_delay_seconds, item.sell_hold_seconds, item.sell_start_delay_seconds, item.sell_percent, item.sell_duration_seconds, item.sell_count, item.sell_enabled));
  });
  const amount = (value: number) => {
    if (!Number.isFinite(value) || value < 0) throw new Error('Buy amount must be a nonnegative SOL number');
  };
  const generatedCount = () => (db.prepare('SELECT generated_count FROM wallet_generation WHERE id = 1').get() as { generated_count: number }).generated_count;
  const addDerived = db.transaction((count: number) => {
    if (!Number.isSafeInteger(count) || count < 1 || count > 10_000) throw new Error('Wallet count must be between 1 and 10000');
    const start = generatedCount();
    if (start + count > 2_147_483_648) throw new Error('Wallet derivation index limit reached');
    const insert = db.prepare('INSERT INTO wallets (position, public_key, secret, amount_sol, buy_delay_seconds, sell_hold_seconds, sell_start_delay_seconds, sell_percent, sell_duration_seconds, sell_count, sell_enabled) VALUES (?, ?, ?, 0, 0, 0, 0, 0, 0, 1, 0)');
    const publicKeys: string[] = [];
    for (let index = start; index < start + count; index++) {
      const keypair = deriveWalletKeypair(config.WALLET_SEED_PHRASE, index);
      insert.run(index + 1, keypair.publicKey.toBase58(), encrypt(keypair.secretKey));
      db.prepare('UPDATE wallets SET derivation_index = ? WHERE position = ?').run(index, index + 1);
      publicKeys.push(keypair.publicKey.toBase58());
    }
    db.prepare('UPDATE wallet_generation SET generated_count = ? WHERE id = 1').run(start + count);
    return publicKeys;
  });
  const savedCount = generatedCount();
  const existingIndexes = new Set(rows().map(row => row.position - 1));
  for (let index = 0; index < savedCount; index++) {
    if (existingIndexes.has(index)) continue;
    const keypair = deriveWalletKeypair(config.WALLET_SEED_PHRASE, index);
    db.prepare('INSERT OR IGNORE INTO wallets (position, public_key, secret, derivation_index, amount_sol, buy_delay_seconds, sell_hold_seconds, sell_start_delay_seconds, sell_percent, sell_duration_seconds, sell_count, sell_enabled) VALUES (?, ?, ?, ?, 0, 0, 0, 0, 0, 0, 1, 0)').run(index + 1, keypair.publicKey.toBase58(), encrypt(keypair.secretKey), index);
  }
  return {
    list() { return rows().map(({ position, public_key, amount_sol, compute_limit, compute_price, buy_delay_seconds, sell_hold_seconds, sell_start_delay_seconds, sell_count, sell_enabled }) => ({ position, publicKey: public_key, amountSol: amount_sol, computeLimit: compute_limit, computePrice: compute_price, buyDelaySeconds: buy_delay_seconds, sellDurationSeconds: sell_hold_seconds, sellStartDelaySeconds: sell_start_delay_seconds, sellCount: sell_count, sellEnabled: sell_enabled === 1 })); },
    snapshot(): LaunchSettings {
      const settings = db.prepare('SELECT mode, jito_tip_sol FROM launch_settings WHERE id = 1').get() as { mode: 'single' | 'bundle'; jito_tip_sol: number };
      const wallets = rows().map(row => {
        const keypair = row.derivation_index === null ? Keypair.fromSecretKey(decrypt(row.secret)) : deriveWalletKeypair(config.WALLET_SEED_PHRASE, row.derivation_index);
        if (keypair.publicKey.toBase58() !== row.public_key) throw new Error('Wallet configuration is corrupt');
        return { publicKey: row.public_key, keypair, amountSol: row.amount_sol, computeLimit: row.compute_limit, computePrice: row.compute_price, buyDelaySeconds: row.buy_delay_seconds, sellHoldSeconds: row.sell_hold_seconds, sellStartDelaySeconds: row.sell_start_delay_seconds, sellPercent: row.sell_percent, sellDurationSeconds: row.sell_hold_seconds, sellCount: row.sell_count, sellEnabled: row.sell_enabled === 1 };
      });
      return { mode: settings.mode, jitoTipSol: settings.jito_tip_sol, wallets };
    },
    settings() { return db.prepare('SELECT mode, jito_tip_sol AS jitoTipSol FROM launch_settings WHERE id = 1').get() as { mode: 'single' | 'bundle'; jitoTipSol: number }; },
    generate: addDerived,
    add(secret: string, amountSol: number) {
      amount(amountSol);
      const keypair = parseKeypair(secret);
      const position = (db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS next FROM wallets').get() as { next: number }).next;
      db.prepare('INSERT INTO wallets (position, public_key, secret, amount_sol, buy_delay_seconds, sell_hold_seconds, sell_start_delay_seconds, sell_percent, sell_duration_seconds, sell_count, sell_enabled) VALUES (?, ?, ?, ?, 0, 0, 0, 0, 0, 1, 0)').run(position, keypair.publicKey.toBase58(), encrypt(keypair.secretKey), amountSol);
      return keypair.publicKey.toBase58();
    },
    setAmount(position: number, amountSol: number) {
      amount(amountSol);
      if (!Number.isInteger(position) || db.prepare('UPDATE wallets SET amount_sol = ? WHERE position = ?').run(amountSol, position).changes !== 1) throw new Error('Invalid wallet position');
    },
    setBuyDelay(position: number, seconds: number) {
      if (!Number.isSafeInteger(seconds) || seconds < 0) throw new Error('Buy delay must be a nonnegative integer in seconds');
      if (db.prepare('UPDATE wallets SET buy_delay_seconds = ? WHERE position = ?').run(seconds, position).changes !== 1) throw new Error('Invalid wallet position');
    },
    setSell(position: number, durationSeconds: number, count: number) {
      if (!Number.isSafeInteger(count) || count < 1 || count > 100) throw new Error('Sell count must be between 1 and 100');
      if (!Number.isSafeInteger(durationSeconds) || durationSeconds < count) throw new Error('Sell duration must be at least the sell count in seconds');
      if (!Number.isInteger(position) || db.prepare('UPDATE wallets SET sell_hold_seconds = ?, sell_percent = 100, sell_duration_seconds = 0, sell_count = ?, sell_enabled = 1 WHERE position = ?').run(durationSeconds, count, position).changes !== 1) throw new Error('Invalid wallet position');
    },
    setSellHold(position: number, seconds: number) {
      if (!Number.isSafeInteger(seconds) || seconds < 0) throw new Error('Sell hold must be a nonnegative integer in seconds');
      if (!Number.isInteger(position) || db.prepare('UPDATE wallets SET sell_start_delay_seconds = ? WHERE position = ?').run(seconds, position).changes !== 1) throw new Error('Invalid wallet position');
    },
    clearSell(position: number) {
      if (!Number.isInteger(position)) throw new Error('Invalid wallet position');
      createSellStore(config.DATA_DIR);
      return db.transaction(() => {
        const wallet = db.prepare('SELECT public_key AS publicKey FROM wallets WHERE position = ?').get(position) as { publicKey: string } | undefined;
        if (!wallet) throw new Error('Invalid wallet position');
        const hasJobs = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sell_jobs'").get();
        const mints = hasJobs ? db.prepare("SELECT DISTINCT mint FROM sell_jobs WHERE wallet_public_key = ? AND state IN ('awaiting_buy', 'scheduled', 'building', 'submitted', 'checking_balance', 'cleanup_building', 'verifying_balance')").all(wallet.publicKey) as { mint: string }[] : [];
        db.prepare('UPDATE wallets SET sell_enabled = 0, sell_percent = 0, sell_hold_seconds = 0, sell_start_delay_seconds = 0, sell_count = 1 WHERE position = ?').run(position);
        if (!hasJobs) return [] as string[];
        db.prepare("UPDATE sell_jobs SET state = 'cancelled', error = 'Sell rule cleared' WHERE wallet_public_key = ? AND is_liquidation = 0 AND state IN ('awaiting_buy', 'scheduled', 'building', 'checking_balance', 'cleanup_building')").run(wallet.publicKey);
        db.prepare("UPDATE sell_jobs SET cancel_after_confirmation = 1 WHERE wallet_public_key = ? AND is_liquidation = 0 AND state = 'submitted'").run(wallet.publicKey);
        const queued: string[] = [];
        for (const { mint } of mints) {
          const existing = db.prepare("SELECT 1 FROM sell_jobs WHERE wallet_public_key = ? AND mint = ? AND is_liquidation = 1 AND state IN ('liquidation_check', 'cleanup_building', 'submitted', 'verifying_balance')").get(wallet.publicKey, mint);
          if (existing) continue;
          db.prepare("INSERT INTO sell_jobs (idempotency_key, mint, wallet_public_key, buy_signature, state, planned_count, completed_count, cleanup_attempted, is_liquidation) VALUES (?, ?, ?, '', 'liquidation_check', 0, 0, 0, 1)").run(`clear-sell-${randomUUID()}`, mint, wallet.publicKey);
          queued.push(mint);
        }
        return queued;
      })();
    },
    disableSell(position: number) {
      if (!Number.isInteger(position)) throw new Error('Invalid wallet position');
      const changed = db.prepare('UPDATE wallets SET sell_enabled = 0, sell_percent = 0, sell_hold_seconds = 0, sell_start_delay_seconds = 0, sell_duration_seconds = 0, sell_count = 1 WHERE position = ?').run(position).changes;
      if (changed !== 1) throw new Error('Invalid wallet position');
      if (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sell_jobs'").get()) {
        db.prepare("UPDATE sell_jobs SET state = 'cancelled', error = 'Sell disabled for wallet' WHERE wallet_public_key = (SELECT public_key FROM wallets WHERE position = ?) AND state IN ('awaiting_buy', 'scheduled', 'building', 'checking_balance', 'cleanup_building')").run(position);
      }
    },
    setMode(mode: string) {
      if (mode !== 'single' && mode !== 'bundle') throw new Error('Mode must be single or bundle');
      db.prepare('UPDATE launch_settings SET mode = ? WHERE id = 1').run(mode);
    },
    setTip(tip: number) {
      if (!Number.isFinite(tip) || tip <= 0) throw new Error('Jito tip must be positive');
      db.prepare('UPDATE launch_settings SET jito_tip_sol = ? WHERE id = 1').run(tip);
    },
    setComputeLimit(position: number, units: number) {
      if (!Number.isSafeInteger(units) || units < 0 || units > 1_400_000) throw new Error('Compute limit must be an integer from 0 to 1400000');
      if (!Number.isInteger(position) || db.prepare('UPDATE wallets SET compute_limit = ? WHERE position = ?').run(units, position).changes !== 1) throw new Error('Invalid wallet position');
    },
    setComputePrice(position: number, microLamports: number) {
      if (!Number.isSafeInteger(microLamports) || microLamports < 0) throw new Error('Compute price must be a nonnegative integer in micro-lamports per unit');
      if (!Number.isInteger(position) || db.prepare('UPDATE wallets SET compute_price = ? WHERE position = ?').run(microLamports, position).changes !== 1) throw new Error('Invalid wallet position');
    }
  };
}

export type WalletStore = ReturnType<typeof createWalletStore>;
