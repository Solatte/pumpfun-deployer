import { Connection, Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import type { Config } from './config.js';
import type { LaunchWallet } from './wallets.js';
import type { BundleResponse } from './pumpdev.js';
import type { BundleSubmission } from './idempotency.js';
import { createHeliusSender, type SenderClient } from './helius-sender.js';

export type ChainCheck = 'confirmed' | 'pending' | 'failed';
type BundleStatus = { confirmation_status?: string; err?: unknown } | null;

export function parseJitoStatus(status: BundleStatus): 'confirmed' | 'pending' | 'failed' {
  if (!status) return 'pending';
  if (status.err != null && !(typeof status.err === 'object' && 'Ok' in status.err)) return 'failed';
  return status.confirmation_status === 'confirmed' || status.confirmation_status === 'finalized' ? 'confirmed' : 'pending';
}

export async function checkBundleOnChain(connection: Pick<Connection, 'getTransaction' | 'getAccountInfo'>, submission: Pick<BundleSubmission, 'mint' | 'signatures'>): Promise<ChainCheck> {
  if (!submission.mint || !submission.signatures.length) return 'pending';
  const transactions = await Promise.all(submission.signatures.map(signature => connection.getTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 })));
  if (transactions.some(transaction => !transaction)) return 'pending';
  if (transactions.some(transaction => !transaction?.meta)) return 'pending';
  if (transactions.some(transaction => transaction?.meta?.err !== null)) return 'failed';
  const create = transactions[0]!;
  const keys = create.transaction.message.staticAccountKeys.map(key => key.toBase58());
  if (!keys.includes(submission.mint)) return 'failed';
  const account = await connection.getAccountInfo(new PublicKey(submission.mint), 'confirmed');
  if (!account) return 'pending';
  const owner = account.owner.toBase58();
  if (owner !== 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' && owner !== 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb') return 'failed';
  return 'confirmed';
}

export type SolanaClient = {
  signAndSend(transaction: string, mintSecretKey: string, creator: LaunchWallet, beforeSend?: (mint: string, signature: string) => void, senderTipSol?: number): Promise<string>;
  submitBundle(bundle: BundleResponse, wallets: LaunchWallet[], callbacks: { beforeSend(mint: string, signatures: string[]): void; onBundleId(bundleId: string): void }): Promise<{ bundleId: string; signatures: string[] }>;
  checkBundle(submission: Pick<BundleSubmission, 'mint' | 'signatures'>): Promise<ChainCheck>;
};

export function createSolanaClient(config: Config, fetchImpl: typeof fetch = fetch, connection: Connection = new Connection(config.RPC_URL, config.CONFIRMATION), sender?: SenderClient): SolanaClient {
  const callJito = async (method: string, params: unknown[]) => {
    const response = await fetchImpl(`${config.JITO_URL.replace(/\/$/, '')}/api/v1/bundles`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const result = await response.json() as { result?: { value?: BundleStatus[] } | string; error?: unknown };
    if (!response.ok || result.error) throw new Error('Jito bundle request failed');
    return result.result;
  };
  return {
    async signAndSend(encodedTransaction, mintSecretKey, creator, beforeSend, senderTipSol) {
      const mint = Keypair.fromSecretKey(bs58.decode(mintSecretKey));
      const transaction = VersionedTransaction.deserialize(bs58.decode(encodedTransaction));
      let signature: string;
      if (senderTipSol !== undefined) {
        const helius = sender ?? createHeliusSender(config);
        const prepared = await helius.prepare(transaction, [creator.keypair, mint], senderTipSol);
        signature = prepared.signature;
        beforeSend?.(mint.publicKey.toBase58(), signature);
        await helius.send(prepared.signed, signature);
      } else {
        transaction.sign([creator.keypair, mint]);
        beforeSend?.(mint.publicKey.toBase58(), bs58.encode(transaction.signatures[0]));
        signature = await connection.sendRawTransaction(transaction.serialize(), { skipPreflight: true, maxRetries: 3 });
      }
      const confirmation = await connection.confirmTransaction(signature, config.CONFIRMATION);
      if (confirmation.value.err) throw new Error('Solana transaction failed');
      return signature;
    },
    checkBundle(submission) { return checkBundleOnChain(connection, submission); },
    async submitBundle(bundle, wallets, callbacks) {
      const mint = Keypair.fromSecretKey(bs58.decode(bundle.mintSecretKey));
      if (mint.publicKey.toBase58() !== bundle.mint) throw new Error('PumpDev mint key does not match mint');
      const expectedBuyers = wallets.filter(wallet => wallet.amountSol > 0);
      if (bundle.transactions.length !== expectedBuyers.length + 1) throw new Error('Unexpected bundle transaction count');
      const signed = bundle.transactions.map((entry, index) => {
        const transaction = VersionedTransaction.deserialize(bs58.decode(entry.transaction));
        const expected = index === 0 ? [wallets[0].publicKey, bundle.mint] : [expectedBuyers[index - 1].publicKey];
        const required = transaction.message.staticAccountKeys.slice(0, transaction.message.header.numRequiredSignatures).map(key => key.toBase58());
        if (required.length !== expected.length || required.some(key => !expected.includes(key))) throw new Error('Bundle transaction signers do not match');
        transaction.sign(index === 0 ? [wallets[0].keypair, mint] : [expectedBuyers[index - 1].keypair]);
        return { encoded: bs58.encode(transaction.serialize()), signature: bs58.encode(transaction.signatures[0]) };
      });
      const signatures = signed.map(item => item.signature);
      callbacks.beforeSend(bundle.mint, signatures);
      const bundleId = await callJito('sendBundle', [signed.map(item => item.encoded)]);
      if (typeof bundleId !== 'string' || !bundleId) throw new Error('Jito did not return a bundle ID');
      callbacks.onBundleId(bundleId);
      const deadline = Date.now() + 60000;
      let lastJitoState: ReturnType<typeof parseJitoStatus> = 'pending';
      while (Date.now() < deadline) {
        const chain = await checkBundleOnChain(connection, { mint: bundle.mint, signatures });
        if (chain === 'confirmed') return { bundleId, signatures };
        const status = await callJito('getBundleStatuses', [[bundleId]]);
        const entry = typeof status === 'object' ? status?.value?.[0] : null;
        lastJitoState = parseJitoStatus(entry ?? null);
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
      throw new Error(lastJitoState === 'failed' ? 'Jito reported failure but on-chain confirmation remains inconclusive' : 'Bundle confirmation inconclusive; inspect saved submission before retrying');
    }
  };
}
