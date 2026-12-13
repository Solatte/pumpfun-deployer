import { describe, expect, it, vi } from 'vitest';
import { Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction, type Connection } from '@solana/web3.js';
import bs58 from 'bs58';
import { checkBundleOnChain, createSolanaClient, parseJitoStatus } from '../src/solana.js';
import { testConfig } from './test-helpers.js';

describe('bundle confirmation', () => {
  it('persists identifiers before Jito send and keeps a timeout inconclusive', async () => {
    vi.useFakeTimers();
    try {
      const creator = Keypair.generate();
      const mint = Keypair.generate();
      const buyer = Keypair.generate();
      const blockhash = Keypair.generate().publicKey.toBase58();
      const create = new VersionedTransaction(new TransactionMessage({ payerKey: creator.publicKey, recentBlockhash: blockhash, instructions: [SystemProgram.createAccount({ fromPubkey: creator.publicKey, newAccountPubkey: mint.publicKey, lamports: 1, space: 82, programId: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA') })] }).compileToV0Message());
      const buy = new VersionedTransaction(new TransactionMessage({ payerKey: buyer.publicKey, recentBlockhash: blockhash, instructions: [SystemProgram.transfer({ fromPubkey: buyer.publicKey, toPubkey: creator.publicKey, lamports: 1 })] }).compileToV0Message());
      const bundle = { mint: mint.publicKey.toBase58(), mintSecretKey: bs58.encode(mint.secretKey), transactions: [{ transaction: bs58.encode(create.serialize()), signers: [], type: '' }, { transaction: bs58.encode(buy.serialize()), signers: [], type: '' }] };
      const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
        const method = JSON.parse(init.body as string).method;
        return new Response(JSON.stringify({ result: method === 'sendBundle' ? 'bundle-id' : { value: [null] } }), { status: 200 });
      });
      const connection = { getTransaction: vi.fn(async () => null), getAccountInfo: vi.fn() } as unknown as Connection;
      let reserved = false;
      let savedId = '';
      const client = createSolanaClient(testConfig(), fetchMock as typeof fetch, connection);
      const pending = client.submitBundle(bundle, [{ publicKey: creator.publicKey.toBase58(), keypair: creator, amountSol: 0 }, { publicKey: buyer.publicKey.toBase58(), keypair: buyer, amountSol: 0.1 }], {
        beforeSend(expectedMint, signatures) { expect(expectedMint).toBe(bundle.mint); expect(signatures).toHaveLength(2); reserved = true; },
        onBundleId(id) { savedId = id; }
      });
      const assertion = expect(pending).rejects.toThrow('inconclusive');
      await vi.advanceTimersByTimeAsync(61000);
      await assertion;
      expect(reserved).toBe(true);
      expect(savedId).toBe('bundle-id');
      expect(fetchMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ method: 'POST' }));
    } finally { vi.useRealTimers(); }
  });
  it('interprets Jito success, explicit failure, and pending statuses', () => {
    expect(parseJitoStatus({ confirmation_status: 'finalized', err: { Ok: null } })).toBe('confirmed');
    expect(parseJitoStatus({ confirmation_status: 'confirmed', err: null })).toBe('confirmed');
    expect(parseJitoStatus({ err: { Err: 'simulation failed' } })).toBe('failed');
    expect(parseJitoStatus(null)).toBe('pending');
    expect(parseJitoStatus({ confirmation_status: 'processed' })).toBe('pending');
  });

  it('requires successful create and buy transactions plus the mint account', async () => {
    const mint = Keypair.generate().publicKey.toBase58();
    const successful = { meta: { err: null }, transaction: { message: { staticAccountKeys: [new PublicKey(mint)] } } };
    const getTransaction = vi.fn(async () => successful);
    const getAccountInfo = vi.fn(async () => ({ owner: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA') }));
    const connection = { getTransaction, getAccountInfo } as unknown as Connection;
    const submission = { mint, signatures: ['create', 'buy'] };
    await expect(checkBundleOnChain(connection, submission)).resolves.toBe('confirmed');
    getAccountInfo.mockResolvedValueOnce({ owner: new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb') });
    await expect(checkBundleOnChain(connection, submission)).resolves.toBe('confirmed');
    expect(getTransaction).toHaveBeenCalledWith('create', { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
    getTransaction.mockResolvedValueOnce(null as any);
    await expect(checkBundleOnChain(connection, submission)).resolves.toBe('pending');
    getTransaction.mockResolvedValueOnce({ ...successful, meta: { err: { InstructionError: [0, 'Custom'] } } });
    await expect(checkBundleOnChain(connection, submission)).resolves.toBe('failed');
    getTransaction.mockResolvedValueOnce(successful).mockResolvedValueOnce({ ...successful, meta: { err: { InstructionError: [0, 'Custom'] } } });
    await expect(checkBundleOnChain(connection, submission)).resolves.toBe('failed');
    getTransaction.mockResolvedValueOnce({ ...successful, meta: null });
    await expect(checkBundleOnChain(connection, submission)).resolves.toBe('pending');
    getAccountInfo.mockResolvedValueOnce(null as any);
    await expect(checkBundleOnChain(connection, submission)).resolves.toBe('pending');
    getTransaction.mockResolvedValueOnce({ ...successful, transaction: { message: { staticAccountKeys: [] } } });
    await expect(checkBundleOnChain(connection, submission)).resolves.toBe('failed');
  });
});
