import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { getAssociatedTokenAddressSync, NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { ComputeBudgetProgram, Keypair, PublicKey, SystemInstruction, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import BN from 'bn.js';
import { createPumpTradeBuilder } from '../src/pump-trades.js';
import { testConfig } from './test-helpers.js';

const require = createRequire(import.meta.url);
const { PUMP_PROGRAM_ID } = require('@pump-fun/pump-sdk') as typeof import('@pump-fun/pump-sdk');
const { OFFLINE_PUMP_AMM_PROGRAM, canonicalPumpPoolPda } = require('@pump-fun/pump-sdk/swap') as typeof import('@pump-fun/pump-sdk/swap');

function fixture(graduated = false, extra?: TransactionInstruction) {
  const user = Keypair.generate().publicKey;
  const mint = Keypair.generate().publicKey;
  const blockhash = Keypair.generate().publicKey.toBase58();
  const pool = canonicalPumpPoolPda(mint, NATIVE_MINT);
  const connection: any = {
    getAccountInfo: vi.fn(async (address: PublicKey) => address.equals(mint) ? { owner: TOKEN_2022_PROGRAM_ID } : graduated && address.equals(pool) ? { owner: OFFLINE_PUMP_AMM_PROGRAM.programId } : null),
    getLatestBlockhash: vi.fn(async () => ({ blockhash }))
  };
  const ix = (programId: PublicKey) => new TransactionInstruction({ programId, keys: [{ pubkey: user, isSigner: true, isWritable: true }, { pubkey: mint, isSigner: false, isWritable: true }], data: Buffer.from([1]) });
  const curve: any = { complete: false, isCashbackCoin: false, tokenTotalSupply: new BN(1000) };
  const online: any = {
    fetchBuyState: vi.fn(async () => ({ bondingCurve: curve, associatedUserAccountInfo: null, curveBaseTokenBalance: new BN(1000), quoteMint: NATIVE_MINT, quoteTokenProgram: TOKEN_PROGRAM_ID })),
    fetchSellState: vi.fn(async () => ({ bondingCurve: curve, bondingCurveAccountInfo: {}, quoteMint: NATIVE_MINT, quoteTokenProgram: TOKEN_PROGRAM_ID })),
    fetchGlobal: vi.fn(async () => ({})), fetchFeeConfig: vi.fn(async () => ({}))
  };
  const offline: any = {
    buyExactQuoteInV3Instructions: vi.fn(async () => [ix(PUMP_PROGRAM_ID), ...(extra ? [extra] : [])]),
    sellV3Instructions: vi.fn(async () => [ix(PUMP_PROGRAM_ID), ...(extra ? [extra] : [])]),
    sellV2Instructions: vi.fn(async () => [ix(PUMP_PROGRAM_ID)])
  };
  const state: any = { pool: { baseMint: mint, quoteMint: NATIVE_MINT, virtualQuoteReserves: new BN(0), coinCreator: user, creator: user, isMayhemMode: false, creatorFeeBps: new BN(0) }, poolBaseAmount: new BN(1000), poolQuoteAmount: new BN(1000), quoteTransferFee: null, globalConfig: {}, baseMintAccount: {}, feeConfig: null };
  const ammOnline: any = { swapSolanaState: vi.fn(async () => state) };
  const ammOffline: any = { buyExactQuoteInV2Instructions: vi.fn(async () => [ix(OFFLINE_PUMP_AMM_PROGRAM.programId), ...(extra ? [extra] : [])]), sellBaseInput: vi.fn(async () => [ix(OFFLINE_PUMP_AMM_PROGRAM.programId), ...(extra ? [extra] : [])]) };
  const quoteBuy = vi.fn(() => new BN(500));
  const quoteSell = vi.fn(() => new BN(100));
  const ammQuoteBuy = vi.fn(() => ({ base: new BN(500), maxQuote: new BN(100_000_000) }));
  const builder = createPumpTradeBuilder(testConfig(), connection, { online, offline, ammOnline, ammOffline, quoteBuy, quoteSell, ammQuoteBuy });
  return { builder, user, mint, pool, connection, online, offline, ammOnline, ammOffline, quoteBuy, quoteSell, ammQuoteBuy };
}

describe('local Pump SDK individual trades', () => {
  it('builds SOL-denominated curve buys and exact raw-token sells with a local priority fee', async () => {
    const f = fixture();
    const buy = VersionedTransaction.deserialize(await f.builder.buildBuy({ publicKey: f.user.toBase58(), mint: f.mint.toBase58(), amountSol: 0.1, computeLimit: 500_000, computePrice: 2_000 }));
    expect(f.quoteBuy.mock.calls[0][0].amount.toString()).toBe('100000000');
    expect(f.offline.buyExactQuoteInV3Instructions.mock.calls[0][0]).toMatchObject({ user: f.user, mint: f.mint, quoteAmount: expect.any(BN), tokenProgram: TOKEN_2022_PROGRAM_ID });
    const raw = 5_173_204_329_288n;
    const sell = VersionedTransaction.deserialize(await f.builder.buildSell({ publicKey: f.user.toBase58(), mint: f.mint.toBase58(), amountRaw: raw }));
    expect(f.quoteSell.mock.calls[0][0].amount.toString()).toBe(raw.toString());
    expect(f.offline.sellV3Instructions.mock.calls[0][0].amount.toString()).toBe(raw.toString());
    for (const tx of [buy, sell]) {
      const instructions = TransactionMessage.decompile(tx.message).instructions;
      expect(instructions.filter(ix => ix.programId.equals(ComputeBudgetProgram.programId))).toHaveLength(2);
      expect(instructions.filter(ix => ix.programId.equals(PUMP_PROGRAM_ID))).toHaveLength(1);
      expect(instructions.some(ix => ix.programId.equals(SystemProgram.programId))).toBe(false);
      expect(tx.message.staticAccountKeys[0].equals(f.user)).toBe(true);
      expect(tx.serialize().length).toBeLessThanOrEqual(1232);
    }
    const buyCompute = TransactionMessage.decompile(buy.message).instructions.slice(0, 2);
    const sellCompute = TransactionMessage.decompile(sell.message).instructions.slice(0, 2);
    expect(buyCompute[0].data.readUInt32LE(1)).toBe(500_000);
    expect(Number(buyCompute[1].data.readBigUInt64LE(1))).toBe(2_000);
    expect(sellCompute[0].data.readUInt32LE(1)).toBe(400_000);
    expect(Number(sellCompute[1].data.readBigUInt64LE(1))).not.toBe(2_000);
  });

  it('uses the canonical PumpSwap pool after graduation and preserves the SOL buy budget', async () => {
    const f = fixture(true);
    await f.builder.buildBuy({ publicKey: f.user.toBase58(), mint: f.mint.toBase58(), amountSol: 0.1 });
    expect(f.ammOnline.swapSolanaState).toHaveBeenCalledWith(f.pool, f.user);
    expect(f.ammQuoteBuy.mock.calls[0][0]).toMatchObject({ quote: expect.any(BN), slippage: 0, tradeV2: true });
    expect(f.ammOffline.buyExactQuoteInV2Instructions.mock.calls[0][1].toString()).toBe('100000000');
    await f.builder.buildSell({ publicKey: f.user.toBase58(), mint: f.mint.toBase58(), amountRaw: 123456789n });
    expect(f.ammOffline.sellBaseInput.mock.calls[0][1].toString()).toBe('123456789');
    expect(f.online.fetchBuyState).not.toHaveBeenCalled();
  });

  it('rejects SDK commission transfers and invalid raw amounts before signing', async () => {
    const user = Keypair.generate().publicKey;
    const recipient = Keypair.generate().publicKey;
    const f = fixture(false, SystemProgram.transfer({ fromPubkey: user, toPubkey: recipient, lamports: 1 }));
    await expect(f.builder.buildBuy({ publicKey: f.user.toBase58(), mint: f.mint.toBase58(), amountSol: 0.1 })).rejects.toThrow('Unexpected SOL transfer');
    await expect(f.builder.buildSell({ publicKey: f.user.toBase58(), mint: f.mint.toBase58(), amountRaw: 0n })).rejects.toThrow('Sell amount');
    await expect(f.builder.buildSell({ publicKey: f.user.toBase58(), mint: f.mint.toBase58(), amountRaw: 2n ** 64n })).rejects.toThrow('Sell amount');
  });
});
