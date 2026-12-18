import { describe, expect, it, vi } from 'vitest';
import { ComputeBudgetProgram, Keypair, LAMPORTS_PER_SOL, SystemProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { createHeliusSender } from '../src/helius-sender.js';
import { testConfig } from './test-helpers.js';

const config = testConfig({ RPC_URL: 'https://mainnet.helius-rpc.com/?api-key=test-key' });

function trade(withPrice = true) {
  const wallet = Keypair.generate();
  const instructions = [
    ...(withPrice ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 500000 })] : []),
    SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 })
  ];
  return { wallet, transaction: new VersionedTransaction(new TransactionMessage({ payerKey: wallet.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58(), instructions }).compileToV0Message()) };
}

describe('Helius Sender singles', () => {
  it('adds a 0.0001 SOL Sender tip while retaining the priority price and routes to SWQOS only', async () => {
    const { wallet, transaction } = trade();
    const tip = Keypair.generate().publicKey;
    const fetchImpl = vi.fn(async (_url: URL, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { params: [string, { encoding: string; skipPreflight: boolean; maxRetries: number }] };
      const sent = VersionedTransaction.deserialize(Buffer.from(body.params[0], 'base64'));
      const message = TransactionMessage.decompile(sent.message);
      expect(message.instructions.some(ix => ix.programId.equals(ComputeBudgetProgram.programId) && ix.data[0] === 3)).toBe(true);
      const tipIx = message.instructions.at(-1)!;
      expect(tipIx.programId.equals(SystemProgram.programId)).toBe(true);
      expect(tipIx.keys[1].pubkey.equals(tip)).toBe(true);
      expect(tipIx.data.readBigUInt64LE(4)).toBe(BigInt(0.0001 * LAMPORTS_PER_SOL));
      expect(body.params[1]).toEqual({ encoding: 'base64', skipPreflight: true, maxRetries: 0 });
      return { ok: true, status: 200, json: async () => ({ result: prepared.signature }) } as Response;
    });
    const sender = createHeliusSender(config, fetchImpl as typeof fetch, undefined, () => tip);
    const prepared = await sender.prepare(transaction, [wallet], 0.0001);
    await sender.send(prepared.signed, prepared.signature);
    const url = new URL(fetchImpl.mock.calls[0][0]);
    expect(url.pathname).toBe('/fast');
    expect(url.searchParams.get('api-key')).toBe('test-key');
    expect(url.searchParams.get('swqos_only')).toBe('true');
  });

  it('rejects transactions without a priority price or an adequate tip before signing', async () => {
    const sender = createHeliusSender(config);
    const { wallet, transaction } = trade(false);
    await expect(sender.prepare(transaction, [wallet], 0.0001)).rejects.toThrow('compute unit price');
    await expect(sender.prepare(transaction, [wallet], 0.000001)).rejects.toThrow('at least');
  });

  it('does not expose the API key or upstream response on submission failure', async () => {
    const sender = createHeliusSender(config, vi.fn(async () => ({ ok: false, status: 502, json: async () => ({ error: 'test-key' }) } as Response)) as typeof fetch);
    await expect(sender.send(new Uint8Array([1]), 'expected')).rejects.toThrow('Helius Sender submission failed (502)');
  });
});
