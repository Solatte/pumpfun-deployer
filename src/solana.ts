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
  submitBundle(bundle: LocalBundle, wallets: LaunchWallet[], callbacks: { beforeSend(mint: string, signatures: string[]): void; onBundleId(bundleId: string): void }): Promise<{ bundleId: string; signatures: string[] }>;
  checkBundle(submission: Pick<BundleSubmission, 'mint' | 'signatures'>): Promise<ChainCheck>;
};

export function createSolanaClient(config: Config, fetchImpl: typeof fetch = fetch, connection: Connection = new Connection(config.RPC_URL, config.CONFIRMATION), sender?: SenderClient): SolanaClient {
  const callJito = async (method: string, params: unknown[]) => {
    const response = await fetchImpl(`${config.JITO_URL.replace(/\/$/, '')}/api/v1/bundles`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const result = await response.json() as { result?: { value?: BundleStatus[] } | string; error?: { message?: string; code?: number } };
    if (!response.ok || result.error) throw new Error(`Jito ${method} failed: ${result.error?.message ?? response.status}`);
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
      if (mint.publicKey.toBase58() !== bundle.mint) throw new Error('Local mint key does not match mint');
      const expectedBuyers = wallets.filter(wallet => wallet.amountSol > 0);
      const creatorBuysInCreate = expectedBuyers.some(wallet => wallet.publicKey === wallets[0]?.publicKey);
      if (bundle.transactions.length !== expectedBuyers.length + 1 - Number(creatorBuysInCreate)) throw new Error('Unexpected bundle transaction count');
      const additionalBuyers = expectedBuyers.filter(wallet => wallet.publicKey !== wallets[0]?.publicKey);
      const signed = await Promise.all(bundle.transactions.map(async (entry, index) => {
        const expected = index === 0 ? [wallets[0].publicKey, bundle.mint] : [additionalBuyers[index - 1].publicKey];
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
      // Simulate the ordered bundle against one bank, preserving signatures and blockhashes.
      type BundleSimulation = { summary?: unknown; transactionResults?: { err?: unknown; logs?: string[] }[] };
      let simulation: BundleSimulation | { value?: BundleSimulation };
      try {
        simulation = await Promise.race([
          (async () => {
            const response = await fetchImpl(config.RPC_URL, {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              signal: AbortSignal.timeout(20_000),
              body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'simulateBundle', params: [{ encodedTransactions: signed.map(item => item.encoded) }, {
            transactionEncoding: 'base64', skipSigVerify: true, replaceRecentBlockhash: true,
            preExecutionAccountsConfigs: signed.map(() => null), postExecutionAccountsConfigs: signed.map(() => null)
              }] })
            });
            const result = await response.json() as { result?: BundleSimulation | { value?: BundleSimulation }; error?: { message?: string } };
            if (!response.ok || result.error) throw new Error(result.error?.message ?? `HTTP ${response.status}`);
            return result.result ?? {};
          })(),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('simulation timed out')), 20_000))
        ]) as typeof simulation;
      } catch (error) {
        throw new Error(`Helius simulateBundle unavailable at ${config.RPC_URL}: ${error instanceof Error ? error.message : 'RPC request failed'}; bundle was not sent`);
      }
      const value: BundleSimulation = ('value' in simulation ? simulation.value : simulation as BundleSimulation) ?? {};
      if (value?.summary !== 'succeeded') throw new Error(`Bundle simulation failed: ${JSON.stringify(value)}; bundle was not sent`);
      const failed = value.transactionResults?.findIndex(result => result.err != null) ?? -1;
      if (failed >= 0) throw new Error(`Bundle simulation transaction ${failed + 1} failed: ${JSON.stringify(value.transactionResults![failed])}; bundle was not sent`);
      callbacks.beforeSend(bundle.mint, signatures);
      const bundleId = await callJito('sendBundle', [signed.map(item => item.encoded), { encoding: 'base64' }]);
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
