import { createRequire } from 'node:module';
import { ASSOCIATED_TOKEN_PROGRAM_ID, NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { ComputeBudgetProgram, Connection, PublicKey, SystemInstruction, SystemProgram, TransactionMessage, VersionedTransaction, type TransactionInstruction } from '@solana/web3.js';
import BN from 'bn.js';
import type { Config } from './config.js';
import { solToLamports } from './pump-bundle.js';

const require = createRequire(import.meta.url);
const { OnlinePumpSdk, PUMP_SDK, PUMP_PROGRAM_ID, getBuyV3TokenAmountFromQuoteAmount, getSellSolAmountFromTokenAmount } = require('@pump-fun/pump-sdk') as typeof import('@pump-fun/pump-sdk');
const { OnlinePumpAmmSdk, PUMP_AMM_SDK, OFFLINE_PUMP_AMM_PROGRAM, canonicalPumpPoolPda, buyQuoteInput } = require('@pump-fun/pump-sdk/swap') as typeof import('@pump-fun/pump-sdk/swap');

export type TradeBuilder = {
  buildBuy(input: { publicKey: string; mint: string; amountSol: number; computeLimit?: number; computePrice?: number }): Promise<Uint8Array>;
  buildSell(input: { publicKey: string; mint: string; amountRaw: bigint }): Promise<Uint8Array>;
};

function minimum(amount: BN, slippage: number): BN {
  if (!Number.isFinite(slippage) || slippage < 0 || slippage > 100) throw new Error('Invalid slippage');
  return amount.muln(Math.floor((100 - slippage) * 100)).divn(10_000);
}

type TradeSdk = {
  online: Pick<InstanceType<typeof OnlinePumpSdk>, 'fetchBuyState' | 'fetchSellState' | 'fetchGlobal' | 'fetchFeeConfig'>;
  offline: Pick<typeof PUMP_SDK, 'buyExactQuoteInV3Instructions' | 'sellV3Instructions' | 'sellV2Instructions'>;
  ammOnline: Pick<InstanceType<typeof OnlinePumpAmmSdk>, 'swapSolanaState'>;
  ammOffline: Pick<typeof PUMP_AMM_SDK, 'buyExactQuoteInV2Instructions' | 'sellBaseInput'>;
  quoteBuy: typeof getBuyV3TokenAmountFromQuoteAmount;
  quoteSell: typeof getSellSolAmountFromTokenAmount;
  ammQuoteBuy: typeof buyQuoteInput;
};

export function createPumpTradeBuilder(config: Config, connection = new Connection(config.RPC_URL, config.CONFIRMATION), adapter?: TradeSdk): TradeBuilder {
  const pump = adapter?.online ?? new OnlinePumpSdk(connection);
  const offline = adapter?.offline ?? PUMP_SDK;
  const amm = adapter?.ammOnline ?? new OnlinePumpAmmSdk(connection);
  const ammOffline = adapter?.ammOffline ?? PUMP_AMM_SDK;
  const quoteBuy = adapter?.quoteBuy ?? getBuyV3TokenAmountFromQuoteAmount;
  const quoteSell = adapter?.quoteSell ?? getSellSolAmountFromTokenAmount;
  const ammQuoteBuy = adapter?.ammQuoteBuy ?? buyQuoteInput;

  async function route(mint: PublicKey) {
    const account = await connection.getAccountInfo(mint, config.CONFIRMATION);
    if (!account || ![TOKEN_PROGRAM_ID.toBase58(), TOKEN_2022_PROGRAM_ID.toBase58()].includes(account.owner.toBase58())) throw new Error('Mint is not an SPL token');
    const tokenProgram = account.owner;
    // A canonical PumpSwap pool exists only after the bonding curve graduates.
    const pool = canonicalPumpPoolPda(mint, NATIVE_MINT);
    const poolAccount = await connection.getAccountInfo(pool, config.CONFIRMATION);
    if (poolAccount && !poolAccount.owner.equals(OFFLINE_PUMP_AMM_PROGRAM.programId)) throw new Error('Canonical PumpSwap pool has an unexpected owner');
    return { tokenProgram, pool: poolAccount ? pool : null };
  }

  async function compile(user: PublicKey, instructions: TransactionInstruction[], maxWrappedLamports: bigint, buyCompute?: { limit: number; price: number }): Promise<Uint8Array> {
    const allowed = new Set([PUMP_PROGRAM_ID.toBase58(), OFFLINE_PUMP_AMM_PROGRAM.programId.toBase58(), ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(), TOKEN_PROGRAM_ID.toBase58(), TOKEN_2022_PROGRAM_ID.toBase58(), SystemProgram.programId.toBase58()]);
    if (!instructions.length || instructions.some(ix => !allowed.has(ix.programId.toBase58()))) throw new Error('Unexpected program in Pump SDK trade');
    const wrappedSolAta = getAssociatedTokenAddressSync(NATIVE_MINT, user);
    for (const ix of instructions.filter(item => item.programId.equals(SystemProgram.programId))) {
      const transfer = SystemInstruction.decodeTransfer(ix);
      if (!transfer.fromPubkey.equals(user) || !transfer.toPubkey.equals(wrappedSolAta)) throw new Error('Unexpected SOL transfer in Pump SDK trade');
      if (transfer.lamports > maxWrappedLamports) throw new Error('Pump SDK trade exceeds the configured SOL budget');
    }
    const units = buyCompute?.limit || 400_000;
    const microLamports = buyCompute ? buyCompute.price : Math.ceil(Number(solToLamports(config.PRIORITY_FEE)) * 1_000_000 / units);
    if (!Number.isSafeInteger(microLamports) || microLamports < 0) throw new Error('Invalid compute price');
    if (buyCompute && (!Number.isSafeInteger(buyCompute.limit) || buyCompute.limit < 0 || buyCompute.limit > 1_400_000)) throw new Error('Invalid compute limit');
    const latest = await connection.getLatestBlockhash(config.CONFIRMATION);
    const compute = buyCompute ? [...(buyCompute.limit > 0 ? [ComputeBudgetProgram.setComputeUnitLimit({ units })] : []), ...(microLamports > 0 ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports })] : [])] : [ComputeBudgetProgram.setComputeUnitLimit({ units }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports })];
    const tx = new VersionedTransaction(new TransactionMessage({ payerKey: user, recentBlockhash: latest.blockhash, instructions: [...compute, ...instructions] }).compileToV0Message());
    const required = tx.message.staticAccountKeys.slice(0, tx.message.header.numRequiredSignatures);
    if (required.length !== 1 || !required[0].equals(user)) throw new Error('Unexpected Pump SDK trade signer');
    const bytes = tx.serialize();
    if (bytes.length > 1232) throw new Error('Pump SDK trade exceeds Solana size limit');
    return bytes;
  }

  return {
    async buildBuy({ publicKey, mint: mintText, amountSol, computeLimit = 0, computePrice = 0 }) {
      const mint = new PublicKey(mintText);
      const user = new PublicKey(publicKey);
      const quoteAmount = new BN(solToLamports(amountSol).toString());
      if (quoteAmount.lten(0)) throw new Error('Buy amount must be positive');
      const { tokenProgram, pool } = await route(mint);
      if (pool) {
        const state = await amm.swapSolanaState(pool, user);
        if (!state.pool.baseMint.equals(mint) || !state.pool.quoteMint.equals(NATIVE_MINT)) throw new Error('PumpSwap pool does not match SOL token');
        const quoted = ammQuoteBuy({ quote: quoteAmount, slippage: 0, quoteTransferFee: state.quoteTransferFee, tradeV2: true, baseReserve: state.poolBaseAmount, quoteReserve: state.poolQuoteAmount, virtualQuoteReserves: state.pool.virtualQuoteReserves, globalConfig: state.globalConfig, baseMintAccount: state.baseMintAccount, baseMint: mint, coinCreator: state.pool.coinCreator, creator: state.pool.creator, feeConfig: state.feeConfig, quoteMint: state.pool.quoteMint, isMayhemMode: state.pool.isMayhemMode, creatorFeeBps: state.pool.creatorFeeBps });
        if (quoted.base.lten(0)) throw new Error('Buy amount is too small');
        const minBase = minimum(quoted.base, config.SLIPPAGE);
        if (minBase.lten(0)) throw new Error('Buy amount is too small for the slippage limit');
        return compile(user, await ammOffline.buyExactQuoteInV2Instructions(state, quoteAmount, minBase), solToLamports(amountSol), { limit: computeLimit, price: computePrice });
      }
      const [state, global, feeConfig] = await Promise.all([pump.fetchBuyState(mint, user, tokenProgram), pump.fetchGlobal(), pump.fetchFeeConfig()]);
      if (state.bondingCurve.complete) throw new Error('Bonding curve completed but PumpSwap pool is not available');
      if (!state.quoteMint.equals(NATIVE_MINT)) throw new Error('Only SOL quoted Pump tokens are supported');
      const amount = quoteBuy({ global, feeConfig, mintSupply: state.bondingCurve.tokenTotalSupply, bondingCurve: state.bondingCurve, amount: quoteAmount, curveBaseTokenBalance: state.curveBaseTokenBalance, quoteTransferFee: state.quoteTransferFee });
      if (amount.lten(0)) throw new Error('Buy amount is too small');
      return compile(user, await offline.buyExactQuoteInV3Instructions({ bondingCurve: state.bondingCurve, associatedUserAccountInfo: state.associatedUserAccountInfo, mint, user, amount, quoteAmount, slippage: config.SLIPPAGE, tokenProgram, quoteTokenProgram: state.quoteTokenProgram }), solToLamports(amountSol), { limit: computeLimit, price: computePrice });
    },
    async buildSell({ publicKey, mint: mintText, amountRaw }) {
      if (amountRaw <= 0n || amountRaw > 0xffff_ffff_ffff_ffffn) throw new Error('Sell amount is outside token unit range');
      const mint = new PublicKey(mintText);
      const user = new PublicKey(publicKey);
      const amount = new BN(amountRaw.toString());
      const { tokenProgram, pool } = await route(mint);
      if (pool) {
        const state = await amm.swapSolanaState(pool, user);
        if (!state.pool.baseMint.equals(mint) || !state.pool.quoteMint.equals(NATIVE_MINT)) throw new Error('PumpSwap pool does not match SOL token');
        return compile(user, await ammOffline.sellBaseInput(state, amount, config.SLIPPAGE, { v2: true }), 0n);
      }
      const [state, global, feeConfig] = await Promise.all([pump.fetchSellState(mint, user, tokenProgram), pump.fetchGlobal(), pump.fetchFeeConfig()]);
      if (state.bondingCurve.complete) throw new Error('Bonding curve completed but PumpSwap pool is not available');
      if (!state.quoteMint.equals(NATIVE_MINT)) throw new Error('Only SOL quoted Pump tokens are supported');
      const quoteAmount = quoteSell({ global, feeConfig, mintSupply: state.bondingCurve.tokenTotalSupply, bondingCurve: state.bondingCurve, amount, quoteTransferFee: state.quoteTransferFee });
      if (quoteAmount.lten(0)) throw new Error('Sell quote is zero');
      const instructions = state.bondingCurve.isCashbackCoin
        ? await offline.sellV2Instructions({ global, bondingCurveAccountInfo: state.bondingCurveAccountInfo, bondingCurve: state.bondingCurve, mint, user, amount, quoteAmount, slippage: config.SLIPPAGE, tokenProgram, quoteTokenProgram: state.quoteTokenProgram })
        : await offline.sellV3Instructions({ bondingCurve: state.bondingCurve, mint, user, amount, quoteAmount, slippage: config.SLIPPAGE, tokenProgram, quoteTokenProgram: state.quoteTokenProgram });
      return compile(user, instructions, 0n);
    }
  };
}
