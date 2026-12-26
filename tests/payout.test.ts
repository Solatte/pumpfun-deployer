import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { gameBps, equalShares, selectMarketCap, splitLamports } from '../src/payout-logic.js';
import { openStore } from '../src/payout-store.js';
import { createService, initialFeeShareholders } from '../src/payout-service.js';

const { PUMP_SDK, OnlinePumpSdk, feeSharingConfigPda } = createRequire(import.meta.url)('@pump-fun/pump-sdk') as typeof import('@pump-fun/pump-sdk');

describe('integrated payout ledger', () => {
  it('saves and sends the exact Helius Sender claim bytes', async () => {
    const dir=mkdtempSync(join(tmpdir(),'deployer-claim-sender-'));
    const payer=Keypair.generate(), mint=Keypair.generate().publicKey;
    const store=openStore(dir,'08'.repeat(32));
    store.register(mint.toBase58(),5,60); store.activate(mint.toBase58(),null);
    const sharingPda=feeSharingConfigPda(mint);
    const curve=vi.spyOn(PUMP_SDK,'decodeBondingCurve').mockReturnValue({creator:sharingPda,quoteMint:PublicKey.default,complete:false} as any);
    const sharing=vi.spyOn(PUMP_SDK,'decodeSharingConfig').mockReturnValue({mint,adminRevoked:true,shareholders:[{address:new PublicKey(store.get(mint.toBase58()).vault),shareBps:10000}]} as any);
    const instruction=SystemProgram.transfer({fromPubkey:payer.publicKey,toPubkey:payer.publicKey,lamports:0});
    const distribute=vi.spyOn(OnlinePumpSdk.prototype,'buildDistributeCreatorFeesInstructions').mockResolvedValue({instructions:[instruction]} as any);
    try {
      const signed=Uint8Array.from([1,2,3,4]);
      const sender={prepare:vi.fn(async()=>({signed,signature:'sender-claim-signature'})),send:vi.fn(async()=>{})};
      const connection={
        getAccountInfo:vi.fn(async()=>({data:Buffer.alloc(0)})),
        getLatestBlockhash:vi.fn(async()=>({blockhash:Keypair.generate().publicKey.toBase58(),lastValidBlockHeight:999})),
        getSignatureStatuses:vi.fn(async()=>({value:[null]})),
        getBlockHeight:vi.fn(async()=>1),
        sendRawTransaction:vi.fn()
      };
      const fetchImpl=vi.fn(async()=>({ok:true,status:200,headers:{get:()=>null},json:async()=>[{
        chainId:'solana',dexId:'pumpfun',baseToken:{address:mint.toBase58()},quoteToken:{address:'So11111111111111111111111111111111111111112'},marketCap:20000,pairAddress:'pair'
      }]}));
      const service=createService({RPC_URL:'http://localhost:8899',PROJECT_VAULT:Keypair.generate().publicKey.toBase58(),PAYOUT_SENDER_TIP_SOL:0.00001,PAYOUT_RPC_RPS:1000},store,
        {snapshot:()=>({wallets:[{keypair:payer}]})},{connection,fetchImpl,sender});
      await expect(service.claim(mint.toBase58())).rejects.toThrow('Transaction awaiting confirmation');
      const row=store.db.prepare("SELECT * FROM transfers WHERE mint=? AND kind='claim'").get(mint.toBase58());
      expect(sender.prepare).toHaveBeenCalledWith(expect.any(VersionedTransaction),[payer],0.00001);
      expect(Buffer.from(row.signed_tx)).toEqual(Buffer.from(signed));
      expect(row.signature).toBe('sender-claim-signature');
      expect(sender.send).toHaveBeenCalledWith(row.signed_tx,row.signature);
      expect(connection.sendRawTransaction).not.toHaveBeenCalled();
    } finally {
      curve.mockRestore(); sharing.mockRestore(); distribute.mockRestore(); store.db.close(); rmSync(dir,{recursive:true,force:true});
    }
  });

  it('uses only the creator-owned initial share for irreversible vault setup', () => {
    const creator=Keypair.generate().publicKey;
    const outsider=Keypair.generate().publicKey;
    const initial={version:2,admin:creator,adminRevoked:false,shareholders:[{address:creator,shareBps:10000}]};
    expect(initialFeeShareholders(initial,creator)).toEqual([creator]);
    expect(() => initialFeeShareholders({...initial,admin:outsider},creator)).toThrow('another authority');
    expect(() => initialFeeShareholders({...initial,adminRevoked:true},creator)).toThrow('already finalized');
    expect(() => initialFeeShareholders({...initial,shareholders:[{address:outsider,shareBps:10000}]},creator)).toThrow('unexpected shareholders');
    expect(() => initialFeeShareholders({...initial,shareholders:[]},creator)).toThrow('unexpected shareholders');
    expect(() => initialFeeShareholders({...initial,version:1},creator)).toThrow('unexpected shareholders');
  });
  it('updates the initial creator share to the per-mint vault and activates after confirmation', async () => {
    const dir=mkdtempSync(join(tmpdir(),'deployer-setup-'));
    const payer=Keypair.generate();
    const mint=Keypair.generate().publicKey;
    let updated=false;
    try {
      const store=openStore(dir,'07'.repeat(32));
      const vault=new PublicKey(store.register(mint.toBase58(),5,60).vault);
      const sharingPda=feeSharingConfigPda(mint);
      const curve={creator:sharingPda,quoteMint:PublicKey.default,complete:false};
      const sharing=()=>({version:2,mint,admin:payer.publicKey,adminRevoked:updated,
        shareholders:[{address:updated?vault:payer.publicKey,shareBps:10000}]});
      const decodeCurve=vi.spyOn(PUMP_SDK,'decodeBondingCurve').mockReturnValue(curve as any);
      const decodeSharing=vi.spyOn(PUMP_SDK,'decodeSharingConfig').mockImplementation(sharing as any);
      const dummy=SystemProgram.transfer({fromPubkey:payer.publicKey,toPubkey:payer.publicKey,lamports:0});
      const update=vi.spyOn(PUMP_SDK,'updateFeeSharesV2').mockResolvedValue(dummy);
      const sweep=vi.spyOn(PUMP_SDK,'sweepCreatorFeeInstruction').mockResolvedValue(dummy);
      try {
        let checks=0, sends=0;
        const connection:any={
          getAccountInfo:vi.fn(async()=>({data:Buffer.alloc(0)})),
          getLatestBlockhash:vi.fn(async()=>({blockhash:Keypair.generate().publicKey.toBase58(),lastValidBlockHeight:1_000_000})),
          getBlockHeight:vi.fn(async()=>1),
          getSignatureStatuses:vi.fn(async()=>{checks++;if(checks<3)return {value:[null]};updated=true;return {value:[{err:null,confirmationStatus:'confirmed'}]};}),
          sendRawTransaction:vi.fn(async()=>{sends++;if(sends===1)throw new Error('RPC 429');return 'accepted';})
        };
        const service=createService({RPC_URL:'http://localhost:8899',PROJECT_VAULT:Keypair.generate().publicKey.toBase58(),PAYOUT_RPC_RPS:1000},store,
          {snapshot:()=>({wallets:[{keypair:payer}]})},{connection});
        await expect(service.setup(mint.toBase58())).rejects.toThrow('RPC 429');
        const signed=store.tx(1);
        expect(signed.status).toBe('signed');
        const instructions=TransactionMessage.decompile(VersionedTransaction.deserialize(signed.signed_tx).message).instructions;
        expect(instructions.slice(0,2).map(ix=>ix.programId.toBase58())).toEqual([ComputeBudgetProgram.programId.toBase58(),ComputeBudgetProgram.programId.toBase58()]);
        expect(instructions[0].data.readUInt32LE(1)).toBe(300_000);
        expect(instructions[1].data.readBigUInt64LE(1)).toBe(1_666_667n);
        await expect(service.setup(mint.toBase58())).rejects.toThrow('Transaction awaiting confirmation');
        expect(store.tx(1).status).toBe('submitted');
        expect(store.tx(1).signature).toBe(signed.signature);
        await service.setup(mint.toBase58());
        expect(update).toHaveBeenCalledWith(expect.objectContaining({
          authority:payer.publicKey,mint,currentShareholders:[payer.publicKey],
          newShareholders:[{address:vault,shareBps:10000}]
        }));
        expect(store.get(mint.toBase58()).status).toBe('active');
        expect(store.tx(1).status).toBe('confirmed');
        expect(connection.sendRawTransaction).toHaveBeenCalledTimes(2);
        expect(sweep).toHaveBeenCalled();
      } finally { decodeCurve.mockRestore(); decodeSharing.mockRestore(); update.mockRestore(); sweep.mockRestore(); store.db.close(); }
    } finally { rmSync(dir,{recursive:true,force:true}); }
  });
  it('uses exact tier boundaries and deterministic shares', () => {
    expect([19999, 20000, 200000, 200001].map(gameBps)).toEqual([3000, 4000, 4000, 5000]);
    expect(splitLamports(101n, 3000)).toEqual({ game: 30n, personal: 71n });
    expect(equalShares(10n, ['B', 'A', 'A', 'C'])).toEqual([
      { wallet: 'A', lamports: 4n }, { wallet: 'B', lamports: 3n }, { wallet: 'C', lamports: 3n }
    ]);
  });
  it('rejects missing market cap and unrelated pairs', () => {
    const mint = 'mint';
    const pair = { chainId: 'solana', dexId: 'pumpfun', baseToken: { address: mint }, quoteToken: { address: 'So11111111111111111111111111111111111111112' }, marketCap: 20000, pairAddress: 'pair' };
    expect(selectMarketCap([pair], mint).marketCap).toBe(20000);
    expect(() => selectMarketCap([{ ...pair, marketCap: null }], mint)).toThrow();
    expect(() => selectMarketCap([{ ...pair, baseToken: { address: 'other' } }], mint)).toThrow();
  });
  it('uses PumpFomo callouts and holds an incomplete response', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deployer-pumpfomo-'));
    try {
      const store = openStore(dir, '04'.repeat(32));
      const mint = Keypair.generate().publicKey.toBase58();
      const caller = Keypair.generate().publicKey.toBase58();
      store.register(mint, 60, 60); store.activate(mint, null);
      store.addPool(mint, 10n);
      const row = store.get(mint), end = row.next_payout;
      store.db.prepare('UPDATE mints SET last_claim_end=? WHERE mint=?').run(end,mint);
      const payer = Keypair.generate();
      let fetchedAt = new Date(end - 1).toISOString();
      const fetchImpl = async (url: URL) => ({ ok: true, json: async () => ({
        data: { callouts: [{ calloutId: 'call-1', coinMint: mint, userId: caller, createdAt: end - 10 }], nextPageToken: '' },
        meta: { fetchedAt }
      }) });
      const wallets = { snapshot: () => ({ wallets: [{ keypair: payer }] }) };
      const connection = { getLatestBlockhash: async () => ({ blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 999 }), getSignatureStatuses: async () => ({ value: [{ confirmationStatus: 'confirmed', err: null }] }), getMinimumBalanceForRentExemption: async () => 329600, getAccountInfo: async () => ({ data: Buffer.alloc(0) }) };
      const service = createService({ RPC_URL: 'http://localhost:8899', PROJECT_VAULT: Keypair.generate().publicKey.toBase58(), PUMPFOMO_API_KEY: 'pf_live_test' }, store, wallets, { fetchImpl, connection });
      await expect(service.payout(mint)).rejects.toThrow('predates payout window');
      expect(store.get(mint).next_payout).toBe(end);
      fetchedAt = new Date(end + 1).toISOString();
      await service.payout(mint);
      expect(store.wallets(mint, row.last_payout_end, end)).toEqual([caller]);
      expect(store.get(mint).last_payout_end).toBe(end);
      store.db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('reconciles a saved signature without sending a replacement', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deployer-recovery-'));
    try {
      const store = openStore(dir, '03'.repeat(32));
      const mint = Keypair.generate().publicKey.toBase58();
      store.register(mint, 60, 60);
      const id = store.event(mint, 'personal', Keypair.generate().publicKey.toBase58(), 100n, 'signed');
      store.db.prepare('UPDATE transfers SET signature=?,signed_tx=?,last_valid_height=? WHERE id=?').run('saved-signature', Buffer.from('bytes'), 99, id);
      let broadcasts = 0;
      const payer = Keypair.generate();
      const connection = { getSignatureStatuses: async () => ({ value: [{ confirmationStatus: 'confirmed', err: null }] }), sendRawTransaction: async () => { broadcasts++; } };
      const wallets = { snapshot: () => ({ wallets: [{ keypair: payer }] }) };
      const service = createService({ RPC_URL: 'http://localhost:8899', PROJECT_VAULT: Keypair.generate().publicKey.toBase58() }, store, wallets, { connection });
      await service.reconcilePending();
      expect(store.tx(id).status).toBe('confirmed');
      expect(broadcasts).toBe(0);
      store.db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('keeps incomplete windows open and tracks independent schedules', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deployer-windows-'));
    try {
      const store = openStore(dir, '02'.repeat(32));
      const mint = Keypair.generate().publicKey.toBase58();
      store.register(mint, 20, 60);
      store.activate(mint, null);
      const first = store.get(mint);
      expect(first.next_payout - first.last_payout_end).toBe(60 * 60_000);
      expect(first.next_claim - first.last_payout_end).toBe(20 * 60_000);
      expect(store.covered(first.last_payout_end, first.next_payout)).toBe(false);
      store.addCoverage(first.last_payout_end, first.next_payout - 1, 'pumpfomo');
      expect(store.covered(first.last_payout_end, first.next_payout)).toBe(false);
      store.addCoverage(first.next_payout - 1, first.next_payout, 'pumpfomo');
      expect(store.covered(first.last_payout_end, first.next_payout)).toBe(true);
      expect(store.wallets(mint, first.last_payout_end, first.next_payout)).toEqual([]);
      store.payoutLater(mint);
      expect(store.get(mint).next_payout).toBe(first.next_payout);
      store.db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('persists encrypted wallets, windows and signatures across restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deployer-payout-'));
    try {
      const mint = Keypair.generate().publicKey.toBase58();
      const store = openStore(dir, '01'.repeat(32));
      const initial = store.register(mint, 30, 60);
      expect(initial.vault).toBe(store.register(mint, 30, 60).vault);
      expect(initial.secret).toBeUndefined();
      expect(store.signer(mint).publicKey.toBase58()).toBe(initial.vault);
      store.activate(mint, 'setup-signature');
      const row = store.get(mint);
      const id = store.event(mint, 'personal', Keypair.generate().publicKey.toBase58(), 100n, 'signed');
      store.db.prepare('UPDATE transfers SET signature=?,signed_tx=?,last_valid_height=? WHERE id=?').run('saved-signature', Buffer.from('bytes'), 99, id);
      store.db.close();
      const restarted = openStore(dir, '01'.repeat(32));
      expect(restarted.get(mint).last_payout_end).toBe(row.last_payout_end);
      expect(restarted.tx(id).signature).toBe('saved-signature');
      restarted.db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
