import { Connection, Keypair, VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import type { Config } from './config.js';

function creatorKeypair(secret: string): Keypair {
  try {
    return Keypair.fromSecretKey(bs58.decode(secret));
  } catch {
    try {
      return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(secret) as number[]));
    } catch {
      throw new Error('CREATOR_PRIVATE_KEY must be base58 or a JSON secret-key array');
    }
  }
}

export type SolanaClient = {
  publicKey: string;
  signAndSend(transaction: string, mintSecretKey: string): Promise<string>;
};

export function createSolanaClient(config: Config): SolanaClient {
  const creator = creatorKeypair(config.CREATOR_PRIVATE_KEY);
  const connection = new Connection(config.RPC_URL, config.CONFIRMATION);
  return {
    publicKey: creator.publicKey.toBase58(),
    async signAndSend(encodedTransaction, mintSecretKey) {
      const mint = Keypair.fromSecretKey(bs58.decode(mintSecretKey));
      const transaction = VersionedTransaction.deserialize(bs58.decode(encodedTransaction));
      transaction.sign([creator, mint]);
      const signature = await connection.sendRawTransaction(transaction.serialize(), { skipPreflight: true, maxRetries: 3 });
      const confirmation = await connection.confirmTransaction(signature, config.CONFIRMATION);
      if (confirmation.value.err) throw new Error(`Solana transaction failed: ${JSON.stringify(confirmation.value.err)}`);
      return signature;
    }
  };
}
