import { Connection, Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import { createKeyPairFromBytes, verifySignature, type SignatureBytes } from '@solana/keys';
import { getTransactionDecoder } from '@solana/transactions';
import { address } from '@solana/addresses';
import bs58 from 'bs58';
import type { Config } from './config.js';
import type { LaunchWallet } from './wallets.js';
import type { LocalBundle } from './pump-bundle.js';
import type { BundleSubmission } from './idempotency.js';
import { createHeliusSender, type SenderClient } from './helius-sender.js';

export type ChainCheck = 'confirmed' | 'pending' | 'failed';
export class BundleSimulationError extends Error {}
type BundleStatus = { confirmation_status?: string; err?: unknown } | null;

export function parseJitoStatus(status: BundleStatus): 'confirmed' | 'pending' | 'failed' {
  if (!status) return 'pending';
  if (status.err != null && !(typeof status.err === 'object' && 'Ok' in status.err)) return 'failed';
  return status.confirmation_status === 'confirmed' || status.confirmation_status === 'finalized' ? 'confirmed' : 'pending';
}

export async function checkBundleOnChain(connection: Pick<Connection, 'getTransaction' | 'getAccountInfo'>, submission: Pick<BundleSubmission, 'mint' | 'signatures'>): Promise<ChainCheck> {
  if (!submission.mint || !submission.signatures.length) return 'pending';
  const transactions = await Promise.all(submission.signatures.map(signature => connection.getTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 1 })));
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
  submitBundle(bundle: LocalBundle, wallets: LaunchWallet[], callbacks: { beforeSend(mint: string, signatures: string[]): void; onBundleId(bundleId: string): void; progress?(step: string, data?: Record<string, unknown>): void }): Promise<{ bundleId: string; signatures: string[] }>;
  checkBundle(submission: Pick<BundleSubmission, 'mint' | 'signatures'>): Promise<ChainCheck>;
};

export function createSolanaClient(config: Config, fetchImpl: typeof fetch = fetch, connection: Connection = new Connection(config.RPC_URL, config.CONFIRMATION), sender?: SenderClient): SolanaClient {
  const callJito = async (method: string, params: unknown[]) => {
    let response: Response;
    try {
      response = await fetchImpl(`${config.JITO_URL.replace(/\/$/, '')}/api/v1/bundles`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(20_000) });
    } catch (error) {
      throw new Error(`Jito ${method} transport failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
    const result = await response.json().catch(() => null) as { result?: { value?: BundleStatus[] } | string; error?: { message?: string; code?: number } } | null;
    if (!response.ok || result?.error) throw new Error(`Jito ${method} failed (HTTP ${response.status})${result?.error?.message ? `: ${result.error.message}` : ''}`);
    if (!result) throw new Error(`Jito ${method} returned invalid JSON (HTTP ${response.status})`);
    return result.result;
  };
  const simulateBundle = async (transactions: string[]) => {
    let response: Response;
    try {
      response = await fetchImpl(config.RPC_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'simulateBundle', params: [{ encodedTransactions: transactions }, { transactionEncoding: 'base64', preExecutionAccountsConfigs: transactions.map(() => null), postExecutionAccountsConfigs: transactions.map(() => null), replaceRecentBlockhash: true, skipSigVerify: true, simulationBank: { commitment: { commitment: config.CONFIRMATION } } }] }), signal: AbortSignal.timeout(20_000) });
    } catch (error) {
      throw new BundleSimulationError(`Bundle simulation unavailable: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
    const payload = await response.json().catch(() => null) as { error?: { message?: string }; result?: { value?: { summary?: unknown; transactionResults?: { err?: unknown; logs?: string[] }[] } } } | null;
    if (!response.ok || payload?.error || !payload?.result?.value) throw new BundleSimulationError(`Bundle simulation failed (HTTP ${response.status})${payload?.error?.message ? `: ${payload.error.message}` : ''}`);
    const { summary, transactionResults } = payload.result.value;
    const failedIndex = transactionResults?.findIndex(result => result.err != null) ?? -1;
    if (failedIndex >= 0) {
      const failed = transactionResults![failedIndex];
      throw new BundleSimulationError(`Bundle simulation transaction ${failedIndex + 1} failed: ${JSON.stringify(failed.err)}${failed.logs?.length ? `; logs: ${failed.logs.slice(-8).join(' | ')}` : ''}`);
    }
    if (summary !== 'succeeded') throw new BundleSimulationError(`Bundle simulation failed: ${JSON.stringify(summary ?? 'missing summary')}`);
    if (transactionResults?.length !== transactions.length) throw new BundleSimulationError('Bundle simulation returned an incomplete transaction result');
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
      if (!bundle.refreshBlockhash) throw new Error('Bundle cannot refresh its blockhash before submission');
      callbacks.progress?.('simulating bundle', { transactionCount: bundle.transactions.length });
      await simulateBundle(bundle.transactions.map(entry => entry.transaction));
      callbacks.progress?.('simulation passed');
      callbacks.progress?.('refreshing blockhash and signatures');
      const current = await bundle.refreshBlockhash();
      callbacks.progress?.('blockhash refreshed', { blockhash: current.blockhash });
      if (current.mint !== bundle.mint || current.mintSecretKey !== bundle.mintSecretKey) throw new Error('Refreshed bundle changed its mint');
      const mint = Keypair.fromSecretKey(bs58.decode(bundle.mintSecretKey));
      if (mint.publicKey.toBase58() !== current.mint) throw new Error('Local mint key does not match mint');
      const expectedBuyers = wallets.filter(wallet => wallet.amountSol > 0);
      const creatorBuysInCreate = expectedBuyers.some(wallet => wallet.publicKey === wallets[0]?.publicKey);
      if (current.transactions.length !== expectedBuyers.length + 1 - Number(creatorBuysInCreate)) throw new Error('Unexpected bundle transaction count');
      const additionalBuyers = expectedBuyers.filter(wallet => wallet.publicKey !== wallets[0]?.publicKey);
      const signed = await Promise.all(current.transactions.map(async (entry, index) => {
        const expected = index === 0 ? [wallets[0].publicKey, current.mint] : [additionalBuyers[index - 1].publicKey];
        if (!entry.signers || entry.signers.length !== expected.length || entry.signers.some(key => !expected.includes(key))) throw new Error('Bundle transaction signers do not match');
        if (!entry.signature || !entry.transaction) throw new Error('Bundle transaction was not signed during build');
        const wire = Buffer.from(entry.transaction, 'base64');
        if (wire.length === 0 || wire.length > 4096 || wire.toString('base64') !== entry.transaction) throw new Error('Invalid v1 bundle transaction encoding or size');
        const transaction = getTransactionDecoder().decode(wire);
        const message = transaction.messageBytes;
        const signatures = transaction.signatures as Record<string, Uint8Array | null>;
        const actualSigners = Object.keys(signatures).sort();
        if (actualSigners.length !== expected.length || actualSigners.some(key => !expected.includes(key))) throw new Error('Bundle transaction signers do not match its message');
        const signerKeys = index === 0 ? [wallets[0].keypair, mint] : [additionalBuyers[index - 1].keypair];
        for (const signer of signerKeys) {
          const keyPair = await createKeyPairFromBytes(signer.secretKey);
          const signature = signatures[signer.publicKey.toBase58()];
          if (!signature || !(await verifySignature(keyPair.publicKey, signature as SignatureBytes, message))) throw new Error('Invalid pre-signed v1 bundle transaction');
        }
        const payer = index === 0 ? wallets[0].publicKey : additionalBuyers[index - 1].publicKey;
        if (entry.signature !== bs58.encode(signatures[address(payer)]!)) throw new Error('Bundle signature does not match transaction');
        return { encoded: entry.transaction, signature: entry.signature };
      }));
      const signatures = signed.map(item => item.signature);
      callbacks.beforeSend(current.mint, signatures);
      callbacks.progress?.('signed submission saved', { mint: current.mint, signatures });
      callbacks.progress?.('sending bundle to Jito');
      const bundleId = await callJito('sendBundle', [signed.map(item => item.encoded), { encoding: 'base64' }]);
      if (typeof bundleId !== 'string' || !bundleId) throw new Error('Jito did not return a bundle ID');
      callbacks.onBundleId(bundleId);
      callbacks.progress?.('checking on-chain confirmation', { bundleId });
      const deadline = Date.now() + 60000;
      let lastJitoState: ReturnType<typeof parseJitoStatus> = 'pending';
      while (Date.now() < deadline) {
        const chain = await checkBundleOnChain(connection, { mint: current.mint, signatures });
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
