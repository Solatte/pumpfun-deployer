import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { getTransactionDecoder } from '@solana/transactions';
import { getCompiledTransactionMessageDecoder } from '@solana/transaction-messages';
import { decompileTransactionMessage } from '@solana/transaction-messages';
import { ComputeBudgetProgram, Keypair, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import BN from 'bn.js';
import bs58 from 'bs58';
import { createPumpBundleBuilder, generatePumpMint, solToLamports } from '../src/pump-bundle.js';
import { createHeliusSender } from '../src/helius-sender.js';
import { testConfig } from './test-helpers.js';
const { PUMP_PROGRAM_ID, PUMP_SDK, newBondingCurve } = createRequire(import.meta.url)('@pump-fun/pump-sdk') as typeof import('@pump-fun/pump-sdk');

const tipAccount = Keypair.generate().publicKey;
const wallet = (amountSol: number) => {
  const keypair = Keypair.generate();
  return { publicKey: keypair.publicKey.toBase58(), keypair, amountSol, computeLimit: 0, computePrice: 0, buyDelaySeconds: 0, sellHoldSeconds: 0, sellPercent: 0 };
};

function fixture(extraInstruction?: TransactionInstruction) {
  const create = vi.fn(async ({ mint, user, uri }) => new TransactionInstruction({ programId: PUMP_PROGRAM_ID, keys: [{ pubkey: mint, isSigner: true, isWritable: true }, { pubkey: user, isSigner: true, isWritable: true }], data: Buffer.concat([Buffer.from([1]), Buffer.from(uri)]) }));
  const buy = vi.fn(async ({ user }) => [new TransactionInstruction({ programId: PUMP_PROGRAM_ID, keys: [{ pubkey: user, isSigner: true, isWritable: true }], data: Buffer.from([2]) }), ...(extraInstruction ? [extraInstruction] : [])]);
  const quote = vi.fn(() => new BN(1_000_000));
  const adapter: any = {
    online: { fetchGlobal: vi.fn(async () => ({})), fetchFeeConfig: vi.fn(async () => ({})) },
    offline: { createV2Instruction: create, buyExactQuoteInV3Instructions: buy },
    quote,
    curve: () => ({ virtualTokenReserves: new BN(1_000_000_000), realTokenReserves: new BN(1_000_000_000), virtualQuoteReserves: new BN(1_000_000_000), realQuoteReserves: new BN(0), tokenTotalSupply: new BN(1_000_000_000) })
  };
  const connection: any = { getLatestBlockhash: vi.fn(async () => ({ blockhash: Keypair.generate().publicKey.toBase58() })), isBlockhashValid: vi.fn(async () => ({ value: true })) };
  const fetchTip = vi.fn(async () => new Response(JSON.stringify({ result: [tipAccount.toBase58()] })));
  const mintPool = { start() {}, async take() { return Keypair.generate(); } };
  return { builder: createPumpBundleBuilder(testConfig(), fetchTip as typeof fetch, connection, adapter, mintPool), create, buy, quote, connection, fetchTip, adapter };
}

function v1Instructions(encoded: string) {
  const transaction = getTransactionDecoder().decode(Buffer.from(encoded, 'base64'));
  const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  return decompileTransactionMessage(message as any).instructions;
}

describe('local Pump SDK creation bundle', () => {
  it('passes holder reward setting to both creation paths', async () => {
    const creator = wallet(0.1);
    const next = wallet(0.2);
    const { connection, fetchTip, adapter, create } = fixture();
    const mintPool = { start() {}, async take() { return Keypair.generate(); } };
    const off = createPumpBundleBuilder(testConfig({ HOLDER_REWARDS: false }), fetchTip as typeof fetch, connection, adapter, mintPool);
    await off.buildSingle({ name: 'Token', symbol: 'TKN', uri: 'uri', creator, buyAmountSol: 0 });
    await off.build({ name: 'Token', symbol: 'TKN', uri: 'uri', creator, buyers: [creator, next], jitoTipSol: 0.0001 });
    expect(create).toHaveBeenNthCalledWith(1, expect.objectContaining({ holderReward: false }));
    expect(create).toHaveBeenNthCalledWith(2, expect.objectContaining({ holderReward: false }));
    const on = createPumpBundleBuilder(testConfig({ HOLDER_REWARDS: true }), fetchTip as typeof fetch, connection, adapter, mintPool);
    await on.buildSingle({ name: 'Token', symbol: 'TKN', uri: 'uri', creator, buyAmountSol: 0 });
    expect(create).toHaveBeenNthCalledWith(3, expect.objectContaining({ holderReward: true }));
  });
  it('uses an immediate mint for single and bundle launches when suffix search is disabled', async () => {
    const creator = wallet(0.1);
    const next = wallet(0.2);
    const { connection, fetchTip, adapter } = fixture();
    const mintPool = { start: vi.fn(), take: vi.fn() };
    const generated = [Keypair.generate(), Keypair.generate()];
    const generateMint = vi.fn(() => generated.shift()!);
    const builder = createPumpBundleBuilder(testConfig({ REQUIRE_PUMP_SUFFIX: false }), fetchTip as typeof fetch, connection, adapter, mintPool, generateMint);
    builder.startMintPool();
    const single = await builder.buildSingle({ name: 'Token', symbol: 'TKN', uri: 'uri', creator, buyAmountSol: 0 });
    const bundle = await builder.build({ name: 'Token', symbol: 'TKN', uri: 'uri', creator, buyers: [creator, next], jitoTipSol: 0.0001 });
    expect(single.mint).toBe(generateMint.mock.results[0].value.publicKey.toBase58());
    expect(bundle.mint).toBe(generateMint.mock.results[1].value.publicKey.toBase58());
    expect(generateMint).toHaveBeenCalledTimes(2);
    expect(mintPool.start).not.toHaveBeenCalled();
    expect(mintPool.take).not.toHaveBeenCalled();
  });
  it('retains the suffix mint pool when the toggle is enabled', async () => {
    const creator = wallet(0);
    const { connection, fetchTip, adapter } = fixture();
    const mint = Keypair.generate();
    const mintPool = { start: vi.fn(), take: vi.fn(async () => mint) };
    const generateMint = vi.fn();
    const builder = createPumpBundleBuilder(testConfig({ REQUIRE_PUMP_SUFFIX: true }), fetchTip as typeof fetch, connection, adapter, mintPool, generateMint);
    builder.startMintPool();
    expect((await builder.buildSingle({ name: 'Token', symbol: 'TKN', uri: 'uri', creator, buyAmountSol: 0 })).mint).toBe(mint.publicKey.toBase58());
    expect(mintPool.start).toHaveBeenCalledOnce();
    expect(mintPool.take).toHaveBeenCalledOnce();
    expect(generateMint).not.toHaveBeenCalled();
  });
  it('uses manually configured compute settings for bundle and single launches', async () => {
    const creator = wallet(0.1);
    const next = wallet(0.2);
    const { builder } = fixture();
    creator.computeLimit = 600_000;
    creator.computePrice = 5_000;
    next.computeLimit = 450_000;
    next.computePrice = 10_000;
    const bundle = await builder.build({ name: 'Token', symbol: 'TKN', uri: 'uri', creator, buyers: [creator, next], jitoTipSol: 0.0001 });
    for (const [index, entry] of bundle.transactions.entries()) {
      const decoded = getTransactionDecoder().decode(Buffer.from(entry.transaction, 'base64'));
      const message = getCompiledTransactionMessageDecoder().decode(decoded.messageBytes);
      const config = decompileTransactionMessage(message as any).config;
      expect(config.computeUnitLimit).toBe(index === 0 ? 600_000 : 450_000);
      expect(config.priorityFeeLamports).toBe(index === 0 ? 3_000n : 4_500n);
    }
    const single = await builder.buildSingle({ name: 'Token', symbol: 'TKN', uri: 'uri', creator, buyAmountSol: 0.1 });
    const instructions = TransactionMessage.decompile(VersionedTransaction.deserialize(bs58.decode(single.transaction)).message).instructions;
    expect(instructions.slice(0, 2).map(ix => ix.programId.toBase58())).toEqual([ComputeBudgetProgram.programId.toBase58(), ComputeBudgetProgram.programId.toBase58()]);
    expect(instructions[0].data.readUInt32LE(1)).toBe(600_000);
    expect(Number(instructions[1].data.readBigUInt64LE(1))).toBe(5_000);
    const zero = await builder.buildSingle({ name: 'Token', symbol: 'TKN', uri: 'uri', creator, buyAmountSol: 0 });
    expect(TransactionMessage.decompile(VersionedTransaction.deserialize(bs58.decode(zero.transaction)).message).instructions.some(ix => ix.programId.equals(ComputeBudgetProgram.programId))).toBe(false);
  });
  it('searches candidates until the mint address ends in pump', async () => {
    const matches = { publicKey: { toBase58: () => 'abc-pump' } } as any;
    const candidates = [{ publicKey: { toBase58: () => 'not-yet' } }, matches];
    const generate = vi.fn(() => candidates.shift()! as any);
    expect(await generatePumpMint(generate)).toBe(matches);
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it('fetches the bundle blockhash only after mint generation and instruction building', async () => {
    const creator = wallet(0.1);
    const { connection, fetchTip } = fixture();
    const order: string[] = [];
    const mintPool = { start() {}, async take() { order.push('mint'); return Keypair.generate(); } };
    connection.getLatestBlockhash.mockImplementation(async () => { order.push('blockhash'); return { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1 }; });
    const create = async ({ mint, user }: any) => { order.push('instructions'); return new TransactionInstruction({ programId: PUMP_PROGRAM_ID, keys: [{ pubkey: mint, isSigner: true, isWritable: true }, { pubkey: user, isSigner: true, isWritable: true }], data: Buffer.from([1]) }); };
    const adapter: any = { online: { fetchGlobal: async () => ({}), fetchFeeConfig: async () => ({}) }, offline: { createV2Instruction: create, buyExactQuoteInV3Instructions: async () => [] }, quote: () => new BN(1), curve: () => ({ virtualTokenReserves: new BN(100), realTokenReserves: new BN(100), virtualQuoteReserves: new BN(100), realQuoteReserves: new BN(0), tokenTotalSupply: new BN(100) }) };
    const builder = createPumpBundleBuilder(testConfig(), fetchTip as typeof fetch, connection, adapter, mintPool);
    await builder.build({ name: 'Token', symbol: 'TKN', uri: 'uri', creator, buyers: [creator], jitoTipSol: 0.0001 });
    expect(order).toEqual(['mint', 'instructions', 'blockhash']);
  });

  it('builds ordered exact-SOL buys, one blockhash, priority instructions, and one Jito tip', async () => {
    const creator = wallet(0.1);
    const next = wallet(0.2);
    const { builder, create, buy, quote, fetchTip } = fixture();
    const result = await builder.build({ name: 'Token', symbol: 'TKN', uri: 'https://example.com/metadata', creator, buyers: [creator, next], jitoTipSol: 0.0001 });
    expect(result.transactions).toHaveLength(2);
    expect(Keypair.fromSecretKey(bs58.decode(result.mintSecretKey)).publicKey.toBase58()).toBe(result.mint);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ name: 'Token', symbol: 'TKN', uri: 'https://example.com/metadata', user: creator.keypair.publicKey, creator: creator.keypair.publicKey }));
    expect(buy.mock.calls.map(([input]) => input.user.toBase58())).toEqual([creator.publicKey, next.publicKey]);
    expect(buy.mock.calls.map(([input]) => input.quoteAmount.toString())).toEqual(['100000000', '200000000']);
    expect(buy.mock.calls.every(([input]) => input.slippage === 90)).toBe(true);
    expect(quote).toHaveBeenCalledTimes(2);
    expect(fetchTip).toHaveBeenCalledWith(expect.stringContaining('/api/v1/getTipAccounts'), expect.objectContaining({ method: 'POST' }));
    const decoded = result.transactions.map(entry => getTransactionDecoder().decode(Buffer.from(entry.transaction, 'base64')));
    expect(decoded.every(tx => tx.messageBytes[0] === 0x81)).toBe(true);
    expect(Object.keys(decoded[0].signatures).sort()).toEqual([creator.publicKey, result.mint].sort());
    expect(Object.keys(decoded[1].signatures)).toEqual([next.publicKey]);
    expect(result.transactions.map(entry => entry.signers)).toEqual([[creator.publicKey, result.mint], [next.publicKey]]);
    const instructions = result.transactions.map(entry => v1Instructions(entry.transaction));
    expect(instructions[0].filter(ix => ix.programAddress === PUMP_PROGRAM_ID.toBase58())).toHaveLength(2);
    expect(instructions[0].filter(ix => ix.programAddress === SystemProgram.programId.toBase58())).toHaveLength(1);
    expect(instructions[1].some(ix => ix.programAddress === SystemProgram.programId.toBase58())).toBe(false);
    const tip = instructions[0].find(ix => ix.programAddress === SystemProgram.programId.toBase58())!;
    expect(tip.accounts?.map(account => account.address)).toContain(tipAccount.toBase58());
    expect(instructions.flat().some(ix => ix.programAddress === 'ComputeBudget111111111111111111111111111111')).toBe(false);
  });

  it('permits a delayed creator while bundling additional buyers', async () => {
    const creator = wallet(0);
    const buyer = wallet(0.2);
    const { builder } = fixture();
    const result = await builder.build({ name: 'Token', symbol: 'TKN', uri: 'uri', creator, buyers: [buyer], jitoTipSol: 0.0001 });
    expect(result.transactions).toHaveLength(2);
    expect(result.transactions[1].signers).toEqual([buyer.publicKey]);
  });

  it('serializes the real SDK create and buy instructions without an extra transfer', async () => {
    const creator = wallet(0.1);
    const global: any = {
      initialVirtualSolReserves: new BN('30000000000'),
      initialVirtualTokenReserves: new BN('1073000000000000'),
      initialRealTokenReserves: new BN('793100000000000'),
      tokenTotalSupply: new BN('1000000000000000'),
      mayhemModeEnabled: false,
      whitelistedQuoteMints: []
    };
    const adapter: any = {
      online: { fetchGlobal: async () => global, fetchFeeConfig: async () => ({}) },
      offline: PUMP_SDK,
      quote: () => new BN('3000000000000'),
      curve: newBondingCurve
    };
    const connection: any = { getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58() }) };
    const fetchTip = async () => new Response(JSON.stringify({ result: [tipAccount.toBase58()] }));
    const builder = createPumpBundleBuilder(testConfig(), fetchTip as typeof fetch, connection, adapter, { start() {}, async take() { return Keypair.generate(); } });
    creator.computeLimit = 150_000;
    creator.computePrice = 5_942_597;
    const result = await builder.build({ name: 'Token', symbol: 'TKN', uri: `https://gateway.pinata.cloud/ipfs/${'b'.repeat(59)}`, creator, buyers: [creator], jitoTipSol: 0.0001 });
    expect(result.transactions).toHaveLength(1);
    const wire = Buffer.from(result.transactions[0].transaction, 'base64');
    expect(wire.length).toBeGreaterThan(1232);
    expect(wire.length).toBeLessThanOrEqual(4096);
    const compiled = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(wire).messageBytes);
    const config = decompileTransactionMessage(compiled as any).config;
    expect(config.computeUnitLimit).toBe(150_000);
    expect(config.priorityFeeLamports).toBe(891_390n);
    const instructions = result.transactions.map(entry => v1Instructions(entry.transaction));
    expect(instructions[0].some(ix => ix.programAddress === PUMP_PROGRAM_ID.toBase58())).toBe(true);
    expect(instructions[0].filter(ix => ix.programAddress === PUMP_PROGRAM_ID.toBase58())).toHaveLength(2);
    expect(instructions[0].filter(ix => ix.programAddress === SystemProgram.programId.toBase58())).toHaveLength(1);
    creator.computeLimit = 700_000;
    creator.computePrice = 1_000;
    const single = await builder.buildSingle({ name: 'Token', symbol: 'TKN', uri: 'https://example.com/metadata', creator, buyAmountSol: 0.1 });
    const singleTx = VersionedTransaction.deserialize(bs58.decode(single.transaction));
    const singleInstructions = TransactionMessage.decompile(singleTx.message).instructions;
    expect(singleInstructions.filter(ix => ix.programId.equals(PUMP_PROGRAM_ID))).toHaveLength(2);
    expect(singleInstructions.some(ix => ix.programId.toBase58() === '47db2zQxySA2fRDrnFKi8cvZRqkZTUUid6Lg4ktCZ1jU')).toBe(false);
    expect(singleInstructions.some(ix => ix.programId.equals(SystemProgram.programId))).toBe(false);
    const mint = Keypair.fromSecretKey(bs58.decode(single.mintSecretKey));
    const sender = createHeliusSender(testConfig({ RPC_URL: 'https://mainnet.helius-rpc.com/?api-key=test' }), fetchTip as typeof fetch, {} as any, () => tipAccount);
    const tipped = await sender.prepare(singleTx, [creator.keypair, mint], 0.0001);
    expect(tipped.signed.length).toBeLessThanOrEqual(1232);
    const createOnly = await builder.buildSingle({ name: 'Token', symbol: 'TKN', uri: 'https://example.com/metadata', creator, buyAmountSol: 0 });
    expect(TransactionMessage.decompile(VersionedTransaction.deserialize(bs58.decode(createOnly.transaction)).message).instructions.filter(ix => ix.programId.equals(PUMP_PROGRAM_ID))).toHaveLength(1);
  });

  it('fits four real SDK buys by putting the Jito tip on creation', async () => {
    const creator = wallet(0.49);
    const buyers = [creator, wallet(0.55), wallet(0.51), wallet(0.63)];
    const global: any = {
      initialVirtualSolReserves: new BN('30000000000'),
      initialVirtualTokenReserves: new BN('1073000000000000'),
      initialRealTokenReserves: new BN('793100000000000'),
      tokenTotalSupply: new BN('1000000000000000'),
      mayhemModeEnabled: false,
      whitelistedQuoteMints: []
    };
    const adapter: any = {
      online: { fetchGlobal: async () => global, fetchFeeConfig: async () => ({}) },
      offline: PUMP_SDK,
      quote: () => new BN('3000000000000'),
      curve: newBondingCurve
    };
    const connection: any = { getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58() }) };
    const fetchTip = async () => new Response(JSON.stringify({ result: [tipAccount.toBase58()] }));
    const builder = createPumpBundleBuilder(testConfig(), fetchTip as typeof fetch, connection, adapter, { start() {}, async take() { return Keypair.generate(); } });
    const result = await builder.build({ name: 'Circus Charlie', symbol: 'CCHARLIE', uri: `https://gateway.pinata.cloud/ipfs/${'b'.repeat(59)}`, creator, buyers, jitoTipSol: 0.0001 });
    expect(result.transactions).toHaveLength(4);
    const transactions = result.transactions.map(entry => getTransactionDecoder().decode(Buffer.from(entry.transaction, 'base64')));
    expect(result.transactions.every(entry => Buffer.from(entry.transaction, 'base64').length <= 4096)).toBe(true);
    const ixs = result.transactions.map(entry => v1Instructions(entry.transaction));
    expect(ixs[0].filter(ix => ix.programAddress === SystemProgram.programId.toBase58())).toHaveLength(1);
    expect(ixs.slice(1).every(instructions => instructions.every(ix => ix.programAddress !== SystemProgram.programId.toBase58()))).toBe(true);
  });

  it('rejects unexpected SDK transfers before signing or submission', async () => {
    const creator = wallet(0.1);
    const extra = SystemProgram.transfer({ fromPubkey: creator.keypair.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1000 });
    const { builder } = fixture(extra);
    await expect(builder.build({ name: 'Token', symbol: 'TKN', uri: 'uri', creator, buyers: [creator], jitoTipSol: 0.0001 })).rejects.toThrow('Unexpected System Program instruction');
  });

  it('rejects a combined version-1 transaction above 4,096 bytes before it can be submitted', async () => {
    const creator = wallet(0.1);
    const { builder } = fixture();
    await expect(builder.build({ name: 'Token', symbol: 'TKN', uri: `https://example.com/${'x'.repeat(5000)}`, creator, buyers: [creator], jitoTipSol: 0.0001 })).rejects.toThrow(/size|4096|transaction/i);
  });

  it('rejects invalid amounts and duplicate buyers', async () => {
    expect(solToLamports(0.0001)).toBe(100_000n);
    expect(() => solToLamports(0.0000000001)).toThrow();
    const creator = wallet(0.1);
    const { builder } = fixture();
    await expect(builder.build({ name: 'Token', symbol: 'TKN', uri: 'uri', creator, buyers: [creator, creator], jitoTipSol: 0.0001 })).rejects.toThrow('Duplicate');
  });

  it('caps the creation bundle at four buys and four transactions', async () => {
    const creator = wallet(0.1);
    const buyers = [creator, wallet(0.1), wallet(0.1), wallet(0.1)];
    const { builder } = fixture();
    const result = await builder.build({ name: 'Token', symbol: 'TKN', uri: 'uri', creator, buyers, jitoTipSol: 0.0001 });
    expect(result.transactions).toHaveLength(4);
    await expect(builder.build({ name: 'Token', symbol: 'TKN', uri: 'uri', creator, buyers: [...buyers, wallet(0.1)], jitoTipSol: 0.0001 })).rejects.toThrow('buyer count');
  });
});
