import { describe, expect, it, vi } from 'vitest';
import { AccountRole } from '@solana/instructions';
import { address } from '@solana/addresses';
import { createKeyPairFromBytes } from '@solana/keys';
import { compileTransaction, getBase64EncodedWireTransaction, getSignatureFromTransaction, signTransaction } from '@solana/transactions';
import { appendTransactionMessageInstructions, createTransactionMessage, setTransactionMessageConfig, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash } from '@solana/transaction-messages';
import { Keypair, PublicKey, SystemProgram, type Connection } from '@solana/web3.js';
import bs58 from 'bs58';
import { checkBundleOnChain, createSolanaClient, parseJitoStatus } from '../src/solana.js';
import { testConfig } from './test-helpers.js';

async function signedV1(payer: Keypair, blockhash: string, additional?: Keypair) {
  const instructions = [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: additional?.publicKey ?? Keypair.generate().publicKey, lamports: 1 })];
  if (additional) instructions.push(SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: additional.publicKey, lamports: 1, space: 82, programId: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA') }));
  const compiled = instructions.map(ix => ({ programAddress: address(ix.programId.toBase58()), accounts: ix.keys.map(meta => ({ address: address(meta.pubkey.toBase58()), role: meta.isSigner ? meta.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER : meta.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY })), data: new Uint8Array(ix.data) }));
  let message: any = createTransactionMessage({ version: 1 });
  message = setTransactionMessageFeePayer(address(payer.publicKey.toBase58()), message);
  message = setTransactionMessageLifetimeUsingBlockhash({ blockhash: address(blockhash) as any, lastValidBlockHeight: 1n }, message);
  message = appendTransactionMessageInstructions(compiled, message);
  message = setTransactionMessageConfig({ computeUnitLimit: 200_000, loadedAccountsDataSizeLimit: 64 * 1024 * 1024, priorityFeeLamports: 1n }, message);
  const tx = compileTransaction(message);
  const signers = await Promise.all([payer, ...(additional ? [additional] : [])].map(key => createKeyPairFromBytes(key.secretKey)));
  const signed = await signTransaction(signers, tx);
  return { transaction: getBase64EncodedWireTransaction(signed), signature: getSignatureFromTransaction(signed) };
}

describe('bundle confirmation', () => {
  it('refreshes an expired signed bundle before reservation or Jito send', async () => {
    const creator = Keypair.generate();
    const mint = Keypair.generate();
    const oldHash = Keypair.generate().publicKey.toBase58();
    const newHash = Keypair.generate().publicKey.toBase58();
    const makeBundle = async (blockhash: string) => ({ mint: mint.publicKey.toBase58(), mintSecretKey: bs58.encode(mint.secretKey), blockhash, transactions: [{ ...await signedV1(creator, blockhash, mint), signers: [creator.publicKey.toBase58(), mint.publicKey.toBase58()] }] });
    const bundle = { ...await makeBundle(oldHash), refreshBlockhash: vi.fn(() => makeBundle(newHash)) };
    const sent: string[] = [];
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const payload = JSON.parse(init.body as string);
      expect(payload.method).toBe('sendBundle');
      sent.push(payload.params[0][0]);
      return new Response(JSON.stringify({ error: { message: 'test stop' } }), { status: 400 });
    });
    const isBlockhashValid = vi.fn().mockResolvedValueOnce({ value: false }).mockResolvedValueOnce({ value: true });
    const connection = { isBlockhashValid } as unknown as Connection;
    const reserved: string[][] = [];
    const client = createSolanaClient(testConfig(), fetchMock as typeof fetch, connection);
    await expect(client.submitBundle(bundle, [{ publicKey: creator.publicKey.toBase58(), keypair: creator, amountSol: 0.1 }], { beforeSend(_mint, signatures) { reserved.push(signatures); }, onBundleId() {} })).rejects.toThrow('test stop');
    expect(bundle.refreshBlockhash).toHaveBeenCalledOnce();
    expect(isBlockhashValid.mock.calls.map(([hash]) => hash)).toEqual([oldHash, newHash]);
    expect(reserved).toHaveLength(1);
    expect(sent).toEqual([(await makeBundle(newHash)).transactions[0].transaction]);
    expect(fetchMock).toHaveBeenCalledOnce();
  });
  it('persists identifiers before Jito send and keeps a timeout inconclusive', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValue(61_000);
    try {
      const creator = Keypair.generate();
      const mint = Keypair.generate();
      const buyer = Keypair.generate();
      const blockhash = Keypair.generate().publicKey.toBase58();
      const create = await signedV1(creator, blockhash, mint);
      const buy = await signedV1(buyer, blockhash);
      const bundle = { mint: mint.publicKey.toBase58(), mintSecretKey: bs58.encode(mint.secretKey), transactions: [{ ...create, signers: [creator.publicKey.toBase58(), mint.publicKey.toBase58()] }, { ...buy, signers: [buyer.publicKey.toBase58()] }] };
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
      await expect(pending).rejects.toThrow('inconclusive');
      expect(reserved).toBe(true);
      expect(savedId).toBe('bundle-id');
      expect(fetchMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ method: 'POST' }));
      expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).method).toBe('sendBundle');
      expect(fetchMock.mock.calls.every(([, init]) => JSON.parse(init.body as string).method !== 'simulateBundle')).toBe(true);
      const sendPayload = fetchMock.mock.calls.map(call => JSON.parse(call[1].body as string)).find(payload => payload.method === 'sendBundle');
      expect(sendPayload.params[1]).toEqual({ encoding: 'base64' });
    } finally { now.mockRestore(); }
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
    expect(getTransaction).toHaveBeenCalledWith('create', { commitment: 'confirmed', maxSupportedTransactionVersion: 1 });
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
