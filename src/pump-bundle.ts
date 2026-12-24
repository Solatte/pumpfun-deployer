import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { createRequire } from 'node:module';
import { AccountRole } from '@solana/instructions';
import { address } from '@solana/addresses';
import { createKeyPairFromBytes } from '@solana/keys';
import { compileTransaction, getBase64EncodedWireTransaction, getSignatureFromTransaction, signTransaction } from '@solana/transactions';
import { appendTransactionMessageInstructions, createTransactionMessage, setTransactionMessageConfig, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash } from '@solana/transaction-messages';
import { AddressLookupTableAccount, ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction, type TransactionInstruction } from '@solana/web3.js';
import BN from 'bn.js';
import bs58 from 'bs58';
import type { Config } from './config.js';
import type { LaunchWallet } from './wallets.js';

// The SDK's ESM entry currently imports a named export from its CommonJS
// agent-payments dependency. Its published CommonJS entry works in Node.
const { getBuyV3TokenAmountFromQuoteAmount, newBondingCurve, OnlinePumpSdk, PUMP_PROGRAM_ID, PUMP_SDK } = createRequire(import.meta.url)('@pump-fun/pump-sdk') as typeof import('@pump-fun/pump-sdk');

export type LocalBundle = { mint: string; mintSecretKey: string; blockhash?: string; refreshBlockhash?: () => Promise<LocalBundle>; transactions: { transaction: string; signature: string; signers: string[] }[] };
export type LocalCreate = { mint: string; mintSecretKey: string; transaction: string };
export type BundleBuilder = {
  startMintPool(): void;
  build(input: { name: string; symbol: string; uri: string; creator: LaunchWallet; buyers: LaunchWallet[]; jitoTipSol: number; progress?: (step: string, data?: Record<string, unknown>) => void }): Promise<LocalBundle>;
  buildSingle(input: { name: string; symbol: string; uri: string; creator: LaunchWallet; buyAmountSol: number }): Promise<LocalCreate>;
};
type BundleSdk = {
  online: Pick<InstanceType<typeof OnlinePumpSdk>, 'fetchGlobal' | 'fetchFeeConfig'>;
  offline: Pick<typeof PUMP_SDK, 'createV2Instruction' | 'buyExactQuoteInV3Instructions'>;
  quote: typeof getBuyV3TokenAmountFromQuoteAmount;
  curve: typeof newBondingCurve;
};

export function solToLamports(sol: number): bigint {
  if (!Number.isFinite(sol) || sol < 0) throw new Error('Invalid SOL amount');
  const lamports = Math.round(sol * 1_000_000_000);
  if (!Number.isSafeInteger(lamports) || lamports / 1_000_000_000 !== sol) throw new Error('SOL amount must resolve to exact lamports');
  return BigInt(lamports);
}

export async function generatePumpMint(generate: () => Keypair = () => Keypair.generate(), yieldEvery = 10_000): Promise<Keypair> {
  for (let attempts = 1; ; attempts++) {
    const candidate = generate();
    if (candidate.publicKey.toBase58().endsWith('pump')) return candidate;
    if (attempts % yieldEvery === 0) await new Promise<void>(resolve => setImmediate(resolve));
  }
}

export function createPumpMintPool(intervalMs = 180_000, generate = generatePumpMint) {
  let ready: Keypair | undefined;
  let generating: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const fill = () => {
    if (ready || generating) return generating;
    generating = generate().then(mint => { ready = mint; }).finally(() => { generating = undefined; });
    return generating;
  };
  return {
    start() { void fill(); timer ??= setInterval(() => { void fill(); }, intervalMs); timer.unref?.(); },
    async take() { this.start(); if (!ready) await fill(); while (!ready) await new Promise<void>(resolve => setTimeout(resolve, 10)); const mint = ready; ready = undefined; void fill(); return mint!; },
    stop() { if (timer) clearInterval(timer); timer = undefined; }
  };
}

async function compile(payer: PublicKey, blockhash: string, lastValidBlockHeight: number, instructions: TransactionInstruction[], expectedSigners: Keypair[], computeLimit: number, computePrice: number, tip?: { account: PublicKey; lamports: bigint }): Promise<{ transaction: string; signature: string }> {
  const allowed = new Set([PUMP_PROGRAM_ID.toBase58(), ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(), SystemProgram.programId.toBase58()]);
  if (instructions.some(ix => !allowed.has(ix.programId.toBase58()))) throw new Error('Unexpected program in Pump SDK bundle instructions');
  if (instructions.some(ix => ix.programId.equals(SystemProgram.programId))) throw new Error('Unexpected System Program instruction in Pump SDK instructions');
  const all = [...instructions];
  if (tip) {
    if (tip.lamports < 1_000n || tip.lamports > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Invalid Jito tip');
    all.push(SystemProgram.transfer({ fromPubkey: payer, toPubkey: tip.account, lamports: Number(tip.lamports) }));
  }
  const converted = all.map(ix => ({ programAddress: address(ix.programId.toBase58()), accounts: ix.keys.map(meta => ({ address: address(meta.pubkey.toBase58()), role: meta.isSigner ? meta.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER : meta.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY })), data: new Uint8Array(ix.data) }));
  let message: any = createTransactionMessage({ version: 1 });
  message = setTransactionMessageFeePayer(address(payer.toBase58()), message);
  message = setTransactionMessageLifetimeUsingBlockhash({ blockhash: address(blockhash) as any, lastValidBlockHeight: BigInt(lastValidBlockHeight ?? 0) }, message);
  message = appendTransactionMessageInstructions(converted, message);
  message = setTransactionMessageConfig({ loadedAccountsDataSizeLimit: 64 * 1024 * 1024, computeUnitLimit: computeLimit, ...(computePrice > 0 ? { priorityFeeLamports: (BigInt(computePrice) * BigInt(computeLimit) + 999_999n) / 1_000_000n } : {}) }, message);
  const tx = compileTransaction(message as any);
  const required = Object.keys(tx.signatures).sort();
  const expected = expectedSigners.map(signer => signer.publicKey.toBase58()).sort();
  if (required.length !== expected.length || required.some((key, index) => key !== expected[index])) throw new Error('Unexpected bundle signer');
  const keyPairs = await Promise.all(expectedSigners.map(signer => createKeyPairFromBytes(signer.secretKey)));
  const signed = await signTransaction(keyPairs, tx);
  const encoded = getBase64EncodedWireTransaction(signed);
  if (Buffer.from(encoded, 'base64').length > 4096) throw new Error('V1 transaction exceeds Solana size limit');
  return { transaction: encoded, signature: getSignatureFromTransaction(signed) };
}

async function compileV0(payer: PublicKey, blockhash: string, instructions: TransactionInstruction[], signers: Keypair[], connection: Connection, config: Config, computeLimit: number, computePrice: number): Promise<string> {
  const all = [...(computeLimit > 0 ? [ComputeBudgetProgram.setComputeUnitLimit({ units: computeLimit })] : []), ...(computePrice > 0 ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: computePrice })] : []), ...instructions];
  const lookupTables: AddressLookupTableAccount[] = [];
  if (config.PUMP_BUNDLE_ALT) {
    const result = await connection.getAddressLookupTable(new PublicKey(config.PUMP_BUNDLE_ALT));
    if (!result.value) throw new Error('Configured Pump ALT was not found');
    lookupTables.push(result.value);
  }
  const message = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: all }).compileToV0Message(lookupTables);
  const transaction = new VersionedTransaction(message);
  transaction.sign(signers);
  const bytes = transaction.serialize();
  if (bytes.length > 1232) throw new Error('Version-0 transaction exceeds Solana size limit');
  return bs58.encode(bytes);
}

export function createPumpBundleBuilder(config: Config, fetchImpl: typeof fetch = fetch, connection: Connection = new Connection(config.RPC_URL, config.CONFIRMATION), adapter?: BundleSdk, mintPool = createPumpMintPool(), generateMint: () => Keypair = () => Keypair.generate()): BundleBuilder {
  const sdk = adapter?.online ?? new OnlinePumpSdk(connection);
  const offline = adapter?.offline ?? PUMP_SDK;
  const quote = adapter?.quote ?? getBuyV3TokenAmountFromQuoteAmount;
  const makeCurve = adapter?.curve ?? newBondingCurve;
  const takeMint = () => config.REQUIRE_PUMP_SUFFIX ? mintPool.take() : Promise.resolve(generateMint());
  return {
    startMintPool() { if (config.REQUIRE_PUMP_SUFFIX) mintPool.start(); },
    async buildSingle({ name, symbol, uri, creator, buyAmountSol }) {
      const mint = await takeMint();
      const creatorKey = creator.keypair.publicKey;
      const create = await offline.createV2Instruction({ mint: mint.publicKey, name, symbol, uri, creator: creatorKey, user: creatorKey, mayhemMode: false, holderReward: config.HOLDER_REWARDS });
      const instructions: TransactionInstruction[] = [create];
      if (buyAmountSol > 0) {
        const [global, feeConfig] = await Promise.all([sdk.fetchGlobal(), sdk.fetchFeeConfig()]);
        const curve = { ...makeCurve(global, undefined, undefined, undefined, config.HOLDER_REWARDS), creator: creatorKey, isMayhemMode: false, isHolderReward: config.HOLDER_REWARDS };
        const quoteAmount = new BN(solToLamports(buyAmountSol).toString());
        const quotedTokens = quote({ global, feeConfig, mintSupply: curve.tokenTotalSupply, bondingCurve: curve, amount: quoteAmount, curveBaseTokenBalance: curve.realTokenReserves });
        if (quotedTokens.lten(0)) throw new Error('Single buy amount is too small');
        instructions.push(...await offline.buyExactQuoteInV3Instructions({ bondingCurve: curve, associatedUserAccountInfo: null, mint: mint.publicKey, user: creatorKey, amount: quotedTokens, quoteAmount, slippage: config.SLIPPAGE, tokenProgram: TOKEN_2022_PROGRAM_ID }));
      }
      const latest = await connection.getLatestBlockhash(config.CONFIRMATION);
      const transaction = await compileV0(creatorKey, latest.blockhash, instructions, [creator.keypair, mint], connection, config, buyAmountSol > 0 ? creator.computeLimit ?? 0 : 0, buyAmountSol > 0 ? creator.computePrice ?? 0 : 0);
      return { mint: mint.publicKey.toBase58(), mintSecretKey: bs58.encode(mint.secretKey), transaction };
    },
    async build({ name, symbol, uri, creator, buyers, jitoTipSol, progress }) {
      if (buyers.length < 1 || buyers.length > 4 || buyers.filter(wallet => wallet.publicKey !== creator.publicKey).length > 3) throw new Error('Invalid creation bundle buyer count');
      if (new Set(buyers.map(wallet => wallet.publicKey)).size !== buyers.length) throw new Error('Duplicate bundle buyer');
      if (buyers.some(wallet => wallet.amountSol <= 0)) throw new Error('Bundle buyers must have positive amounts');
      const tipLamports = solToLamports(jitoTipSol);
      progress?.('fetching Jito tip accounts');
      const tipResponse = await fetchImpl(`${config.JITO_URL.replace(/\/$/, '')}/api/v1/getTipAccounts`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTipAccounts', params: [] }) });
      const tipData = await tipResponse.json() as { result?: string[]; error?: unknown };
      if (!tipResponse.ok || tipData.error || !tipData.result?.length) throw new Error('Unable to fetch Jito tip account');
      const tipAccount = new PublicKey(tipData.result[Math.floor(Math.random() * tipData.result.length)]);
      progress?.('fetching Pump global and fee accounts');
      const [global, feeConfig] = await Promise.all([sdk.fetchGlobal(), sdk.fetchFeeConfig()]);
      progress?.('waiting for pump mint address');
      const mint = await takeMint();
      progress?.('mint address ready', { mint: mint.publicKey.toBase58() });
      const creatorKey = creator.keypair.publicKey;
      const create = await offline.createV2Instruction({ mint: mint.publicKey, name, symbol, uri, creator: creatorKey, user: creatorKey, mayhemMode: false, holderReward: config.HOLDER_REWARDS });
      const creatorBuy = buyers.find(wallet => wallet.publicKey === creator.publicKey);
      const creatorBuyInstructions: TransactionInstruction[] = [];
      const additionalInstructions: { wallet: LaunchWallet; instructions: TransactionInstruction[] }[] = [];
      let curve = { ...makeCurve(global, undefined, undefined, undefined, config.HOLDER_REWARDS), creator: creatorKey, isMayhemMode: false, isHolderReward: config.HOLDER_REWARDS };
      for (const wallet of buyers) {
        progress?.('building buy instructions', { wallet: wallet.publicKey });
        const quoteAmount = new BN(solToLamports(wallet.amountSol).toString());
        const quotedTokens = quote({ global, feeConfig, mintSupply: curve.tokenTotalSupply, bondingCurve: curve, amount: quoteAmount, curveBaseTokenBalance: curve.realTokenReserves });
        if (quotedTokens.lten(0)) throw new Error('Bundle buy amount is too small');
        const buy = await offline.buyExactQuoteInV3Instructions({ bondingCurve: curve, associatedUserAccountInfo: null, mint: mint.publicKey, user: wallet.keypair.publicKey, amount: quotedTokens, quoteAmount, slippage: config.SLIPPAGE, tokenProgram: TOKEN_2022_PROGRAM_ID });
        if (wallet.publicKey === creator.publicKey) creatorBuyInstructions.push(...buy);
        else additionalInstructions.push({ wallet, instructions: buy });
        const netQuote = quotedTokens.mul(curve.virtualQuoteReserves).div(curve.virtualTokenReserves.sub(quotedTokens)).addn(1);
        curve = { ...curve, virtualTokenReserves: curve.virtualTokenReserves.sub(quotedTokens), realTokenReserves: curve.realTokenReserves.sub(quotedTokens), virtualQuoteReserves: curve.virtualQuoteReserves.add(netQuote), realQuoteReserves: curve.realQuoteReserves.add(netQuote) };
      }
      const refreshBlockhash = async (): Promise<LocalBundle> => {
        progress?.('fetching blockhash for bundle build');
        const latest = await connection.getLatestBlockhash(config.CONFIRMATION);
        const createTx = await compile(creatorKey, latest.blockhash, latest.lastValidBlockHeight, [create, ...creatorBuyInstructions], [creator.keypair, mint], creatorBuy ? creator.computeLimit || 700_000 : 400_000, creatorBuy ? creator.computePrice ?? 0 : 0, { account: tipAccount, lamports: tipLamports });
        const additional = await Promise.all(additionalInstructions.map(async ({ wallet, instructions }) => ({ ...await compile(wallet.keypair.publicKey, latest.blockhash, latest.lastValidBlockHeight, instructions, [wallet.keypair], wallet.computeLimit || 400_000, wallet.computePrice ?? 0), signers: [wallet.publicKey] })));
        return { mint: mint.publicKey.toBase58(), mintSecretKey: bs58.encode(mint.secretKey), blockhash: latest.blockhash, refreshBlockhash, transactions: [{ ...createTx, signers: [creator.publicKey, mint.publicKey.toBase58()] }, ...additional] };
      };
      return refreshBlockhash();
    }
  };
}
