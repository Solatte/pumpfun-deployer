import { ComputeBudgetProgram, Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction, type AddressLookupTableAccount } from '@solana/web3.js';
import bs58 from 'bs58';
import type { Config } from './config.js';

// Helius Sender's designated mainnet tip accounts, not Jito's tip accounts.
const TIP_ACCOUNTS = [
  '4ACfpUFoaSD9bfPdeu6DBt89gB6ENTeHBXCAi87NhDEE',
  'D2L6yPZ2FmmmTKPgzaMKdhu6EWZcTpLy1Vhx8uvZe7NZ',
  '9bnz4RShgq1hAnLnZbP8kbgBg1kEmcJBYQq3gQbmnSta',
  '5VY91ws6B2hMmBFRsXkoAAdsPHBJwRfBht4DXox3xkwn',
  '2nyhqdwKcJZR2vcqCyrYsaPVdAnFoJjiksCXJ7hfEYgD',
  '2q5pghRs6arqVjRvT5gfgWfWcHWmw1ZuCzphgd5KfWGJ',
  'wyvPkWjVZz1M8fHQnMMCDTQDbkManefNNhweYk5WkcF',
  '3KCKozbAaF75qEU33jtzozcJ29yJuaLJTy2jFdzUY8bT',
  '4vieeGHPYPG2MmyPRcYjdiDmmhN3ww7hsFNap8pVN3Ey',
  '4TQLFNWK8AovT1gFvda5jfw2oJeRMKEmw7aH6MGBJ3or'
].map(value => new PublicKey(value));

export type PreparedSenderTransaction = { signed: Uint8Array; signature: string };
export type SenderClient = {
  prepare(transaction: VersionedTransaction, signers: Keypair[], tipSol: number): Promise<PreparedSenderTransaction>;
  send(signed: Uint8Array, expectedSignature: string): Promise<void>;
};

function senderUrl(config: Config): URL {
  const rpc = new URL(config.RPC_URL);
  const apiKey = rpc.searchParams.get('api-key');
  if (rpc.hostname !== 'mainnet.helius-rpc.com' || !apiKey) throw new Error('Helius Sender requires a mainnet Helius RPC_URL with an api-key');
  const url = new URL(config.HELIUS_SENDER_URL);
  url.searchParams.set('api-key', apiKey);
  url.searchParams.set('swqos_only', 'true');
  return url;
}

export function createHeliusSender(config: Config, fetchImpl: typeof fetch = fetch,
  rpc: Pick<Connection, 'getAddressLookupTable'> = new Connection(config.RPC_URL, config.CONFIRMATION),
  chooseTipAccount: () => PublicKey = () => TIP_ACCOUNTS[Math.floor(Math.random() * TIP_ACCOUNTS.length)]): SenderClient {
  const url = senderUrl(config);
  return {
    async prepare(transaction, signers, tipSol) {
      if (!Number.isFinite(tipSol) || tipSol < 0.000005) throw new Error('Helius SWQOS tip must be at least 0.000005 SOL');
      const lamports = Math.round(tipSol * LAMPORTS_PER_SOL);
      if (!Number.isSafeInteger(lamports)) throw new Error('Invalid Helius Sender tip amount');
      const lookupTables: AddressLookupTableAccount[] = [];
      for (const lookup of ('addressTableLookups' in transaction.message ? transaction.message.addressTableLookups : [])) {
        const response = await rpc.getAddressLookupTable(lookup.accountKey);
        if (!response.value) throw new Error('Sender transaction address lookup table is missing');
        lookupTables.push(response.value);
      }
      const message = TransactionMessage.decompile(transaction.message, { addressLookupTableAccounts: lookupTables });
      if (!message.instructions.some(ix => ix.programId.equals(ComputeBudgetProgram.programId) && ix.data[0] === 3)) {
        throw new Error('PumpDev transaction is missing a compute unit price instruction required by Helius Sender');
      }
      const payer = signers[0]?.publicKey;
      if (!payer || !payer.equals(message.payerKey)) throw new Error('Sender tip payer does not match transaction payer');
      message.instructions.push(SystemProgram.transfer({ fromPubkey: payer, toPubkey: chooseTipAccount(), lamports }));
      const tipped = new VersionedTransaction(message.compileToV0Message(lookupTables));
      tipped.sign(signers);
      const signed = tipped.serialize();
      if (signed.length > 1232) throw new Error('Sender transaction exceeds Solana packet size after adding tip');
      return { signed, signature: bs58.encode(tipped.signatures[0]) };
    },
    async send(signed, expectedSignature) {
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'sendTransaction', params: [Buffer.from(signed).toString('base64'), { encoding: 'base64', skipPreflight: true, maxRetries: 0 }] })
        });
      } catch {
        throw new Error('Helius Sender transport failed; inspect the saved signature');
      }
      const payload = await response.json().catch(() => ({})) as { result?: string; error?: unknown };
      if (!response.ok || payload.error || payload.result !== expectedSignature) throw new Error(`Helius Sender submission failed (${response.status})`);
    }
  };
}
