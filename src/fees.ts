import Database from 'better-sqlite3';
import { Connection, PublicKey, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { createRequire } from 'node:module';
import type { Config } from './config.js';
import type { WalletStore } from './wallets.js';

const require = createRequire(import.meta.url);
const { OnlinePumpSdk } = require('@pump-fun/pump-sdk') as { OnlinePumpSdk: new (connection: Connection) => any };

export function createFeeSweeper(config: Config, wallets: Pick<WalletStore, 'snapshot'>, connection = new Connection(config.RPC_URL, config.CONFIRMATION)) {
  let running = false;
  function mints(): string[] {
    const db = new Database(`${config.DATA_DIR}/deployer.sqlite`, { readonly: true });
    try {
      const found = new Set<string>();
      for (const row of db.prepare('SELECT result_json FROM idempotency').all() as { result_json: string }[]) {
        try { const value = JSON.parse(row.result_json) as { mint?: string }; if (value.mint) found.add(value.mint); } catch { /* ignore malformed audit rows */ }
      }
      for (const row of db.prepare('SELECT mint FROM uncertain_submission WHERE mint IS NOT NULL').all() as { mint: string }[]) if (row.mint) found.add(row.mint);
      return [...found];
    } finally { db.close(); }
  }
  return { async sweepAll() {
    if (running) throw new Error('A fee sweep is already running');
    running = true;
    try {
      const payer = wallets.snapshot().wallets[0];
      if (!payer) throw new Error('No wallet 1 configured');
      const sdk = new OnlinePumpSdk(connection);
      const results: unknown[] = [];
      for (const mintText of mints()) {
        try {
          const built = await sdk.buildDistributeCreatorFeesInstructions(new PublicKey(mintText), { payer: payer.keypair.publicKey });
          if (!built.instructions.length) { results.push({ mint: mintText, state: 'skipped', reason: 'No fee instructions' }); continue; }
          const latest = await connection.getLatestBlockhash(config.CONFIRMATION);
          const tx = new VersionedTransaction(new TransactionMessage({ payerKey: payer.keypair.publicKey, recentBlockhash: latest.blockhash, instructions: built.instructions }).compileToV0Message());
          tx.sign([payer.keypair]);
          const signature = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
          await connection.confirmTransaction({ signature, blockhash: latest.blockhash, lastValidBlockHeight: latest.lastValidBlockHeight }, config.CONFIRMATION);
          results.push({ mint: mintText, state: 'confirmed', signature, graduated: built.isGraduated });
        } catch (error) { results.push({ mint: mintText, state: 'failed', error: error instanceof Error ? error.message : 'Fee sweep failed' }); }
      }
      return { tokens: results.length, results };
    } finally { running = false; }
  }};
}
