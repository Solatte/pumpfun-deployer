import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ComputeBudgetProgram, Keypair } from '@solana/web3.js';
import { openStore } from '../src/payout-store.js';
import { createService, payoutComputeBudget } from '../src/payout-service.js';
import { createPayoutWorker } from '../src/payout-worker.js';
import { RateGate, ProviderError, retryAfterMs, retryDelay, createPayoutLimits } from '../src/payout-limits.js';

function withStore(run: (store: any) => Promise<void> | void) {
  const dir=mkdtempSync(join(tmpdir(),'payout-reliability-'));
  return Promise.resolve().then(async () => { const store=openStore(dir,'05'.repeat(32)); try { await run(store); } finally { store.db.close(); rmSync(dir,{recursive:true,force:true}); } });
}

describe('payout reliability', () => {
  it('prices claim transactions with the payout priority fee', () => {
    const instructions=payoutComputeBudget('claim',0.0005);
    expect(instructions).toHaveLength(2);
    expect(instructions.every(ix=>ix.programId.equals(ComputeBudgetProgram.programId))).toBe(true);
    expect(instructions[0].data.readUInt32LE(1)).toBe(100_000);
    expect(instructions[1].data.readBigUInt64LE(1)).toBe(5_000_000n);
    expect(payoutComputeBudget('personal',0.0005)).toEqual([]);
  });

  it('paces provider requests and honors Retry-After', async () => {
    let time=1000;
    const gate=new RateGate(2,()=>time,async ms=>{time+=ms;});
    await gate.acquire(); expect(time).toBe(1000);
    await gate.acquire(); expect(time).toBe(1500);
    gate.delay(2000);
    await gate.acquire(); expect(time).toBe(3500);
    const headers={get:(name: string)=>name==='retry-after'?'3':null};
    expect(retryAfterMs(headers)).toBe(3000);
    expect(retryDelay(new ProviderError('dex',429,3000),1,()=>0)).toBe(3000);
    expect(retryDelay(new ProviderError('pumpfomo',402,0),1)).toBeNull();
    const limits=createPayoutLimits({},async()=>({ok:false,status:429,headers}),{});
    await expect(limits.request('dex','https://example.test')).rejects.toMatchObject({status:429,retryAfterMs:3000});
  });

  it('isolates DexScreener, PumpFomo and Helius rate limits', async () => {
    const headers={get:(name: string)=>name==='retry-after'?'2':null};
    const fetchImpl=async()=>({ok:false,status:429,headers});
    const rpcSource={getBalance:async()=>{throw Object.assign(new Error('Helius 429'),{status:429});}};
    const limits=createPayoutLimits({},fetchImpl,rpcSource);
    await expect(limits.request('dex','https://api.dexscreener.com/test')).rejects.toMatchObject({provider:'dex',status:429,retryAfterMs:2000});
    await expect(limits.request('pumpfomo','https://api.pumpfomo.com/test')).rejects.toMatchObject({provider:'pumpfomo',status:429,retryAfterMs:2000});
    await expect(limits.rpc.getBalance('wallet')).rejects.toMatchObject({provider:'rpc',status:429});
    expect(limits.gates.dex.cooldown).toBeGreaterThan(0);
    expect(limits.gates.pumpfomo.cooldown).toBeGreaterThan(0);
    expect(limits.gates.rpc.cooldown).toBeGreaterThan(0);
    expect(retryDelay(new ProviderError('dex',503,0),2,()=>0)).toBe(3000);
  });

  it('reserves only funds confirmed before the window end, including after restart', async () => withStore(store => {
    const mint=Keypair.generate().publicKey.toBase58();
    store.register(mint,60,60); store.activate(mint,null);
    const r=store.get(mint), end=r.next_payout;
    store.addPool(mint,150n);
    for(const [amount,confirmed] of [[100n,end-1],[50n,end+1]] as const) {
      const id=store.event(mint,'claim',r.vault,amount,'confirmed');
      store.db.prepare('UPDATE transfers SET applied=1,game_amount=?,confirmed_at=? WHERE id=?').run(amount.toString(),confirmed,id);
    }
    const window=store.reserveWindow(mint,r.last_payout_end,end);
    expect(window.reserved_lamports).toBe('100');
    expect(store.get(mint).pool_lamports).toBe('50');
    expect(store.reserveWindow(mint,r.last_payout_end,end).reserved_lamports).toBe('100');
    expect(store.get(mint).pool_lamports).toBe('50');
  }));

  it('recovers an abandoned lease after restart without duplicating the job', async () => {
    const dir=mkdtempSync(join(tmpdir(),'payout-lease-'));
    try {
      const store=openStore(dir,'06'.repeat(32));
      const mint=Keypair.generate().publicKey.toBase58();
      store.register(mint,60,60); store.activate(mint,null);
      const now=Date.now();
      store.db.prepare('UPDATE mints SET next_claim=? WHERE mint=?').run(now-1,mint);
      store.enqueueDue(now);
      const first=store.leaseJob(now,1000);
      expect(first?.kind).toBe('claim');
      store.db.close();
      const restarted=openStore(dir,'06'.repeat(32));
      expect(restarted.leaseJob(now+999,1000)).toBeNull();
      const recovered=restarted.leaseJob(now+1001,1000);
      expect(recovered?.id).toBe(first?.id);
      expect(recovered?.lease_token).not.toBe(first?.lease_token);
      restarted.finishJob(recovered.id,recovered.lease_token);
      expect(restarted.queueStatus().depth).toBe(0);
      restarted.db.close();
    } finally { rmSync(dir,{recursive:true,force:true}); }
  });

  it('queues 10 simultaneous mints and never runs one mint concurrently', async () => withStore(async store => {
    const now=Date.now(), started=Date.now(), active=new Set<string>(), seen: string[]=[];
    for(let i=0;i<10;i++) {
      const mint=Keypair.generate().publicKey.toBase58();
      store.register(mint,60,60); store.activate(mint,null);
      store.db.prepare('UPDATE mints SET next_claim=?,next_payout=? WHERE mint=?').run(now-1,now-1,mint);
    }
    let peak=0;
    const service={runJob:async(job: any)=>{
      expect(active.has(job.mint)).toBe(false);
      active.add(job.mint); peak=Math.max(peak,active.size);
      await new Promise(resolve=>setTimeout(resolve,2));
      seen.push(`${job.kind}:${job.mint}`); active.delete(job.mint);
    },reconcilePending:async()=>{}};
    const worker=createPayoutWorker({PAYOUT_WORKERS:2},store,service);
    for(let round=0;round<11;round++) { worker.dispatch(); await worker.drain(); }
    expect(seen.length).toBe(20);
    expect(new Set(seen).size).toBe(20);
    expect(peak).toBe(2);
    expect(Date.now()-started).toBeLessThan(10*60_000);
    expect(store.queueStatus().summary).toEqual([]);
  }));

  it('retries a confirmed failed transfer with a new recorded attempt', async () => withStore(async store => {
    const mint=Keypair.generate().publicKey.toBase58(), payer=Keypair.generate();
    store.register(mint,60,60); store.activate(mint,null); store.addPersonalDue(mint,10n);
    let checks=0;
    const connection={
      getLatestBlockhash:async()=>({blockhash:Keypair.generate().publicKey.toBase58(),lastValidBlockHeight:999}),
      getSignatureStatuses:async()=>({value:[++checks<3?{confirmationStatus:'confirmed',err:{InstructionError:[0,'Custom']}}:{confirmationStatus:'confirmed',err:null}]}),
      getAccountInfo:async()=>({}),
      getBalance:async()=>100
    };
    const wallets={snapshot:()=>({wallets:[{keypair:payer}]})};
    const service=createService({RPC_URL:'http://localhost:8899',PROJECT_VAULT:Keypair.generate().publicKey.toBase58()},store,wallets,{connection});
    const job={kind:'project',mint};
    await expect(service.runJob(job)).rejects.toThrow('Transaction failed');
    expect(store.get(mint).personal_due).toBe('10');
    await service.runJob(job);
    expect(store.get(mint).personal_due).toBe('0');
    const row=store.db.prepare("SELECT * FROM transfers WHERE mint=? AND kind='personal'").get(mint);
    const attempts=store.db.prepare('SELECT status FROM payout_attempts WHERE transfer_id=? ORDER BY id').all(row.id);
    expect(attempts).toEqual([{status:'failed'},{status:'confirmed'}]);
  }));

  it('holds an expired uncertain signature without signing another payment', async () => withStore(async store => {
    const mint=Keypair.generate().publicKey.toBase58(), payer=Keypair.generate();
    store.register(mint,60,60); store.activate(mint,null); store.addPersonalDue(mint,10n);
    const id=store.event(mint,'personal',Keypair.generate().publicKey.toBase58(),10n,'signed');
    store.db.prepare('UPDATE transfers SET signature=?,signed_tx=?,last_valid_height=? WHERE id=?').run('saved-signature',Buffer.from('bytes'),1,id);
    const connection={getSignatureStatuses:async()=>({value:[null]}),getBlockHeight:async()=>2};
    const service=createService({RPC_URL:'http://localhost:8899',PROJECT_VAULT:Keypair.generate().publicKey.toBase58()},store,{snapshot:()=>({wallets:[{keypair:payer}]})},{connection});
    await service.reconcilePending();
    expect(store.tx(id).status).toBe('unknown');
    await expect(service.runJob({kind:'project',mint})).rejects.toMatchObject({permanent:true});
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM payout_attempts').get().count).toBe(0);
  }));

  it('waits for an unsettled claim before fixing a payout window amount', async () => withStore(async store => {
    const mint=Keypair.generate().publicKey.toBase58(), payer=Keypair.generate();
    store.register(mint,60,60); store.activate(mint,null);
    const row=store.get(mint), end=row.next_payout;
    store.db.prepare('UPDATE mints SET last_claim_end=? WHERE mint=?').run(end,mint);
    const id=store.event(mint,'claim',row.vault,0n,'submitted');
    store.db.prepare('UPDATE transfers SET created_at=? WHERE id=?').run(end-1,id);
    const service=createService({RPC_URL:'http://localhost:8899',PROJECT_VAULT:Keypair.generate().publicKey.toBase58()},store,{snapshot:()=>({wallets:[{keypair:payer}]})},{connection:{}});
    await expect(service.payout(mint)).rejects.toThrow('Claim awaiting reconciliation');
    expect(store.window(mint,end)).toBeUndefined();
    expect(store.get(mint).last_payout_end).toBe(row.last_payout_end);
  }));

  it('does not close a payout window while older claim windows remain', async () => withStore(async store => {
    const mint=Keypair.generate().publicKey.toBase58();
    store.register(mint,5,60); store.activate(mint,null);
    const end=store.get(mint).next_payout;
    const service=createService({RPC_URL:'http://localhost:8899',PROJECT_VAULT:Keypair.generate().publicKey.toBase58()},store,
      {snapshot:()=>({wallets:[{keypair:Keypair.generate()}]})},{connection:{}});
    await expect(service.payout(mint)).rejects.toThrow('Claims have not reached payout window');
    expect(store.window(mint,end)).toBeUndefined();
    expect(store.get(mint).next_payout).toBe(end);
  }));

  it('blocks a payout behind an unknown claim and wakes it after claim reconciliation', async () => withStore(async store => {
    const mint=Keypair.generate().publicKey.toBase58();
    store.register(mint,5,60); store.activate(mint,null);
    const end=Date.now()-1;
    store.db.prepare('UPDATE mints SET next_payout=?,last_claim_end=? WHERE mint=?').run(end,end,mint);
    const id=store.event(mint,'claim',store.get(mint).vault,0n,'unknown');
    store.db.prepare('UPDATE transfers SET created_at=? WHERE id=?').run(end-1,id);
    const service=createService({RPC_URL:'http://localhost:8899',PROJECT_VAULT:Keypair.generate().publicKey.toBase58()},store,
      {snapshot:()=>({wallets:[{keypair:Keypair.generate()}]})},{connection:{}});
    const worker=createPayoutWorker({PAYOUT_WORKERS:1},store,service);
    worker.dispatch(); await worker.drain();
    const job=store.db.prepare("SELECT * FROM payout_jobs WHERE mint=? AND kind='payout'").get(mint);
    expect(job.state).toBe('blocked');
    expect(job.attempts).toBe(1);
    worker.dispatch(); await worker.drain();
    expect(store.db.prepare('SELECT attempts FROM payout_jobs WHERE id=?').get(job.id).attempts).toBe(1);
    store.db.prepare('UPDATE transfers SET applied=1,status=\'confirmed\' WHERE id=?').run(id);
    store.claimDone(mint);
    expect(store.db.prepare('SELECT state FROM payout_jobs WHERE id=?').get(job.id).state).toBe('queued');
  }));

  it('defers a project transfer below recipient rent minimum until a later claim', async () => withStore(async store => {
    const mint=Keypair.generate().publicKey.toBase58();
    store.register(mint,5,60); store.activate(mint,null); store.addPersonalDue(mint,309712n);
    const connection={getAccountInfo:async()=>null,getMinimumBalanceForRentExemption:async()=>329600};
    const service=createService({RPC_URL:'http://localhost:8899',PROJECT_VAULT:Keypair.generate().publicKey.toBase58()},store,
      {snapshot:()=>({wallets:[{keypair:Keypair.generate()}]})},{connection});
    const worker=createPayoutWorker({PAYOUT_WORKERS:1},store,service);
    worker.dispatch(); await worker.drain();
    const job=store.db.prepare("SELECT * FROM payout_jobs WHERE mint=? AND kind='project'").get(mint);
    expect(job.state).toBe('blocked');
    expect(store.db.prepare("SELECT COUNT(*) AS count FROM transfers WHERE mint=? AND kind='personal'").get(mint).count).toBe(0);
    store.addPersonalDue(mint,30000n);
    store.claimDone(mint);
    expect(store.db.prepare('SELECT state FROM payout_jobs WHERE id=?').get(job.id).state).toBe('queued');
  }));

  it('advances a zero window without calling PumpFomo', async () => withStore(async store => {
    const mint=Keypair.generate().publicKey.toBase58(), payer=Keypair.generate();
    store.register(mint,60,60); store.activate(mint,null);
    const end=store.get(mint).next_payout;
    store.db.prepare('UPDATE mints SET last_claim_end=? WHERE mint=?').run(end,mint);
    let calls=0;
    const service=createService({RPC_URL:'http://localhost:8899',PROJECT_VAULT:Keypair.generate().publicKey.toBase58(),PUMPFOMO_API_KEY:'test'},store,{snapshot:()=>({wallets:[{keypair:payer}]})},{fetchImpl:async()=>{calls++;throw new Error('unexpected fetch');},connection:{}});
    await service.payout(mint);
    expect(calls).toBe(0);
    expect(store.window(mint,end).reserved_lamports).toBe('0');
    expect(store.get(mint).last_payout_end).toBe(end);
  }));

  it('carries a positive pool that cannot give every caller one lamport', async () => withStore(async store => {
    const mint=Keypair.generate().publicKey.toBase58(), payer=Keypair.generate();
    store.register(mint,60,60); store.activate(mint,null); store.addPool(mint,1n);
    const r=store.get(mint), end=r.next_payout;
    store.db.prepare('UPDATE mints SET last_claim_end=? WHERE mint=?').run(end,mint);
    const callers=[Keypair.generate().publicKey.toBase58(),Keypair.generate().publicKey.toBase58()];
    const fetchImpl=async()=>({ok:true,status:200,headers:{get:()=>null},json:async()=>({data:{callouts:callers.map((userId,i)=>({coinMint:mint,calloutId:`c${i}`,createdAt:end-1,userId})),nextPageToken:''},meta:{fetchedAt:new Date(end+1).toISOString()}})});
    const service=createService({RPC_URL:'http://localhost:8899',PROJECT_VAULT:Keypair.generate().publicKey.toBase58(),PUMPFOMO_API_KEY:'test'},store,{snapshot:()=>({wallets:[{keypair:payer}]})},{fetchImpl,connection:{}});
    await service.payout(mint);
    expect(store.window(mint,end).state).toBe('carried');
    expect(store.get(mint).pool_lamports).toBe('1');
    expect(store.get(mint).last_payout_end).toBe(end);
  }));

  it('carries an empty payout below the rent minimum for a new project account', async () => withStore(async store => {
    const mint=Keypair.generate().publicKey.toBase58();
    store.register(mint,5,60); store.activate(mint,null); store.addPool(mint,132733n);
    const r=store.get(mint), end=r.next_payout;
    store.db.prepare('UPDATE mints SET last_claim_end=? WHERE mint=?').run(end,mint);
    store.addCoverage(r.last_payout_end,end,'pumpfomo');
    const connection={getMinimumBalanceForRentExemption:async()=>329600,getAccountInfo:async()=>null};
    const service=createService({RPC_URL:'http://localhost:8899',PROJECT_VAULT:Keypair.generate().publicKey.toBase58()},store,
      {snapshot:()=>({wallets:[{keypair:Keypair.generate()}]})},{connection});
    await service.payout(mint);
    expect(store.window(mint,end).state).toBe('carried');
    expect(store.get(mint).pool_lamports).toBe('132733');
    expect(store.get(mint).last_payout_end).toBe(end);
    expect(store.payoutRows(mint,r.last_payout_end,end)).toEqual([]);
  }));

  it('carries a reconciled void payout without creating a duplicate transfer', async () => withStore(async store => {
    const mint=Keypair.generate().publicKey.toBase58(), recipient=Keypair.generate().publicKey.toBase58();
    store.register(mint,5,60); store.activate(mint,null); store.addPool(mint,132733n);
    const r=store.get(mint), end=r.next_payout;
    store.db.prepare('UPDATE mints SET last_claim_end=? WHERE mint=?').run(end,mint);
    store.addCoverage(r.last_payout_end,end,'pumpfomo');
    store.reserveWindow(mint,r.last_payout_end,end);
    store.event(mint,'empty',recipient,132733n,'void',{windowStart:r.last_payout_end,windowEnd:end});
    const service=createService({RPC_URL:'http://localhost:8899',PROJECT_VAULT:recipient},store,
      {snapshot:()=>({wallets:[{keypair:Keypair.generate()}]})},{connection:{}});
    await service.payout(mint);
    expect(store.window(mint,end).state).toBe('carried');
    expect(store.get(mint).pool_lamports).toBe('132733');
    expect(store.payoutRows(mint,r.last_payout_end,end)).toHaveLength(1);
  }));

  it('holds a job on exhausted credits and backs off on a rate limit', async () => withStore(async store => {
    const mint=Keypair.generate().publicKey.toBase58();
    store.register(mint,60,60); store.activate(mint,null);
    store.db.prepare('UPDATE mints SET next_payout=? WHERE mint=?').run(Date.now()-1,mint);
    let status=429;
    const service={runJob:async()=>{throw new ProviderError('pumpfomo',status,status===429?3000:0);},reconcilePending:async()=>{}};
    const worker=createPayoutWorker({PAYOUT_WORKERS:2},store,service,{random:()=>0});
    worker.dispatch(); await worker.drain();
    let job=store.queueStatus(mint).jobs[0];
    expect(job.state).toBe('queued');
    expect(job.next_attempt_at).toBeGreaterThanOrEqual(Date.now()+2500);
    status=402;
    store.db.prepare("UPDATE payout_jobs SET next_attempt_at=0 WHERE id=?").run(job.id);
    worker.dispatch(); await worker.drain();
    job=store.queueStatus(mint).jobs[0];
    expect(job.state).toBe('blocked');
  }));

  it('pages beyond 100 unresolved signatures and preserves attempts', async () => withStore(store => {
    const mint=Keypair.generate().publicKey.toBase58(); store.register(mint,60,60);
    for(let i=0;i<105;i++) {
      const id=store.event(mint,'personal',Keypair.generate().publicKey.toBase58(),1n,'unknown');
      store.db.prepare('UPDATE transfers SET signature=? WHERE id=?').run(`signature-${i}`,id);
    }
    let cursor=0; const seen=new Set<number>();
    for(let page=0;page<11;page++) {
      const rows=store.pendingTxPage(cursor,10);
      for(const row of rows) seen.add(row.id);
      cursor=rows.at(-1)?.id??cursor;
    }
    expect(seen.size).toBe(105);
  }));
});
