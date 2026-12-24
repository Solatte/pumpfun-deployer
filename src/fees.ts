import Database from 'better-sqlite3';
import { Connection, PublicKey, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { createRequire } from 'node:module';
import type { Config } from './config.js';
import type { WalletStore } from './wallets.js';

const require = createRequire(import.meta.url);
const { OnlinePumpSdk, PUMP_SDK } = require('@pump-fun/pump-sdk') as { OnlinePumpSdk: new (connection: Connection) => any; PUMP_SDK: any };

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
        const payoutDb = new Database(`${config.DATA_DIR}/deployer.sqlite`, { readonly: true });
        let enrolled = false;
        try { if (payoutDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mints'").get()) enrolled = !!payoutDb.prepare('SELECT 1 FROM mints WHERE mint=?').get(mintText); } finally { payoutDb.close(); }
        if (enrolled) { results.push({ mint: mintText, state: 'skipped', reason: 'Managed by payout scheduler' }); continue; }
        try {
          const mint = new PublicKey(mintText);
          let instructions: any[];
          let graduated = false;
          try {
            const built = await sdk.buildDistributeCreatorFeesInstructions(mint, { payer: payer.keypair.publicKey });
            instructions = built.instructions;
            graduated = built.isGraduated;
          } catch (error) {
            const message = error instanceof Error ? error.message : '';
            if (!message.includes('Sharing config not found')) throw error;
            // Ordinary creator-reward coins do not have a FeeSharingConfig.
            // Use the documented collect_creator_fee_v2 / AMM collection path.
            const state = await sdk.fetchBuyState(mint, payer.keypair.publicKey);
            instructions = await sdk.collectCoinCreatorFeeV2Instructions(
              state.bondingCurve.creator,
              state.quoteMint,
              state.quoteTokenProgram,
              payer.keypair.publicKey,
            );
          }
          if (!instructions.length) { results.push({ mint: mintText, state: 'skipped', reason: 'No fee instructions' }); continue; }
          const latest = await connection.getLatestBlockhash(config.CONFIRMATION);
          const tx = new VersionedTransaction(new TransactionMessage({ payerKey: payer.keypair.publicKey, recentBlockhash: latest.blockhash, instructions }).compileToV0Message());
          tx.sign([payer.keypair]);
          const signature = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
          await connection.confirmTransaction({ signature, blockhash: latest.blockhash, lastValidBlockHeight: latest.lastValidBlockHeight }, config.CONFIRMATION);
          results.push({ mint: mintText, state: 'confirmed', signature, graduated });
        } catch (error) { results.push({ mint: mintText, state: 'failed', error: error instanceof Error ? error.message : 'Fee sweep failed' }); }
      }
      return { tokens: results.length, results };
    } finally { running = false; }
  }};
}
