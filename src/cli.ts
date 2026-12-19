import { stdin, stdout } from 'node:process';
import { loadConfig } from './config.js';
import { createWalletStore } from './wallets.js';
import { readBundleSubmission } from './idempotency.js';
import { createSolanaClient } from './solana.js';
import { createSellStore, sellDueAt } from './sells.js';
import { createBuyStore } from './buys.js';

const [group, action, ...args] = process.argv.slice(2);
const usage = 'Usage: npm run config -- wallet list | wallet add <amount-sol> | wallet remove <position> | wallet move <from> <to> | wallet set-amount <position> <amount-sol> | wallet set-buy-delay <position> <seconds> | wallet set-sell <position> <total-sell-duration-seconds> <interval-count> | wallet set-sell-hold <position> <seconds> | wallet disable-sell <position> | wallet clear-sell <position> | buys list | buys inspect <job-id> | sells list | sells inspect <job-id> | mode <single|bundle> | tip <sol> | show | submission <idempotency-key>';
const integer = (value: string) => { const n = Number(value); if (!Number.isInteger(n)) throw new Error('Invalid wallet position'); return n; };
const number = (value: string) => { const n = Number(value); if (!value || !Number.isFinite(n)) throw new Error('Invalid SOL amount'); return n; };

async function readSecret(): Promise<string> {
  if (!stdin.isTTY) {
    let value = '';
    for await (const chunk of stdin) value += chunk.toString();
    return value.trim();
  }
  stdout.write('Private key: ');
  stdin.setRawMode(true);
  stdin.resume();
  return await new Promise<string>((resolve, reject) => {
    let secret = '';
    const onData = (chunk: Buffer) => {
      for (const byte of chunk) {
        if (byte === 3) { cleanup(); reject(new Error('Cancelled')); return; }
        if (byte === 13 || byte === 10) { cleanup(); stdout.write('\n'); resolve(secret.trim()); return; }
        if (byte === 127 || byte === 8) secret = secret.slice(0, -1);
        else secret += String.fromCharCode(byte);
      }
    };
    const cleanup = () => { stdin.off('data', onData); stdin.setRawMode(false); stdin.pause(); };
    stdin.on('data', onData);
  });
}

async function main() {
  const config = loadConfig();
  if (group === 'submission' && action && args.length === 0) {
    const submission = readBundleSubmission(config.DATA_DIR, action);
    if (!submission) throw new Error('Submission not found');
    if (!submission.mint || !submission.signatures.length) {
      console.log({ idempotencyKey: action, state: 'legacy unresolved', note: 'Mint or create signature required for manual reconciliation' });
      return;
    }
    const state = await createSolanaClient(config).checkBundle(submission);
    console.log({ idempotencyKey: action, state, mint: submission.mint, bundleId: submission.bundleId ?? null, signatures: submission.signatures });
    return;
  }
  if (group === 'sells' && action === 'list' && args.length === 0) {
    const current = new Map(createWalletStore(config).list().map(wallet => [wallet.publicKey, wallet]));
    console.table(createSellStore(config.DATA_DIR).list().map(job => {
      const wallet = current.get(job.walletPublicKey);
      const dueAt = sellDueAt(job, wallet?.sellStartDelaySeconds ?? 0, wallet?.sellDurationSeconds ?? 0, wallet?.sellCount ?? 1);
      const { signedTransaction: _signedTransaction, ...safeJob } = job;
      return { ...safeJob, dueAt: dueAt !== null ? new Date(dueAt * 1000).toISOString() : null, sellStartDelaySeconds: job.firstDueAt !== null && job.buyConfirmedAt !== null ? job.firstDueAt - job.buyConfirmedAt : wallet?.sellStartDelaySeconds ?? null, sellDurationSeconds: job.plannedDurationSeconds ?? wallet?.sellDurationSeconds ?? null, sellCount: job.plannedCount ?? wallet?.sellCount ?? null };
    }));
    return;
  }
  if (group === 'buys' && action === 'list' && args.length === 0) {
    console.table(createBuyStore(config.DATA_DIR).list().map(({ signedTransaction, ...job }) => ({ ...job, dueAt: job.createConfirmedAt !== null ? new Date((job.createConfirmedAt + job.delaySeconds) * 1000).toISOString() : null })));
    return;
  }
  if (group === 'buys' && action === 'inspect' && args.length === 1) {
    const job = createBuyStore(config.DATA_DIR).get(integer(args[0]));
    if (!job) throw new Error('Buy job not found');
    const { signedTransaction, ...details } = job;
    console.log({ ...details, dueAt: job.createConfirmedAt !== null ? new Date((job.createConfirmedAt + job.delaySeconds) * 1000).toISOString() : null });
    return;
  }
  if (group === 'sells' && action === 'inspect' && args.length === 1) {
    const sells = createSellStore(config.DATA_DIR);
    const job = sells.get(integer(args[0]));
    if (!job) throw new Error('Sell job not found');
    const wallet = createWalletStore(config).list().find(item => item.publicKey === job.walletPublicKey);
    const dueAt = sellDueAt(job, wallet?.sellStartDelaySeconds ?? 0, wallet?.sellDurationSeconds ?? 0, wallet?.sellCount ?? 1);
    const { signedTransaction: _signedTransaction, ...safeJob } = job;
    console.log({ ...safeJob, sellStartDelaySeconds: job.firstDueAt !== null && job.buyConfirmedAt !== null ? job.firstDueAt - job.buyConfirmedAt : wallet?.sellStartDelaySeconds ?? null, sellDurationSeconds: job.plannedDurationSeconds ?? wallet?.sellDurationSeconds ?? null, dueAt: dueAt !== null ? new Date(dueAt * 1000).toISOString() : null, steps: sells.steps(job.id), intervalAttempts: sells.intervalAttempts(job.id), finalAttempts: sells.finalAttempts(job.id) });
    return;
  }
  const store = createWalletStore(config);
  if (group === 'wallet' && action === 'list' && args.length === 0) console.table(store.list());
  else if (group === 'wallet' && action === 'add' && args.length === 1) console.log('Added', store.add(await readSecret(), number(args[0])));
  else if (group === 'wallet' && action === 'remove' && args.length === 1) store.remove(integer(args[0]));
  else if (group === 'wallet' && action === 'move' && args.length === 2) store.move(integer(args[0]), integer(args[1]));
  else if (group === 'wallet' && action === 'set-amount' && args.length === 2) store.setAmount(integer(args[0]), number(args[1]));
  else if (group === 'wallet' && action === 'set-buy-delay' && args.length === 2) store.setBuyDelay(integer(args[0]), number(args[1]));
  else if (group === 'wallet' && action === 'set-sell' && args.length === 3) store.setSell(integer(args[0]), number(args[1]), integer(args[2]));
  else if (group === 'wallet' && action === 'set-sell-hold' && args.length === 2) store.setSellHold(integer(args[0]), number(args[1]));
  else if (group === 'wallet' && action === 'disable-sell' && args.length === 1) store.disableSell(integer(args[0]));
  else if (group === 'wallet' && action === 'clear-sell' && args.length === 1) console.log({ queuedLiquidationMints: store.clearSell(integer(args[0])) });
  else if (group === 'mode' && action && args.length === 0) store.setMode(action);
  else if (group === 'tip' && action && args.length === 0) store.setTip(number(action));
  else if (group === 'show' && !action) console.log({ ...store.settings(), wallets: store.list() });
  else throw new Error(usage);
}

main().catch(error => { console.error(error instanceof Error ? error.message : 'Configuration failed'); process.exitCode = 1; });
