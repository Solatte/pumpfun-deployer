// @ts-nocheck
import { createRequire } from 'node:module';
import bs58 from 'bs58';
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { gameBps, splitLamports, equalShares, selectMarketCap } from './payout-logic.js';
import { createPayoutLimits, ProviderError } from './payout-limits.js';
import { createHeliusSender } from './helius-sender.js';

const require=createRequire(import.meta.url);
const {bondingCurvePda,feeSharingConfigPda,OnlinePumpSdk,PUMP_SDK,canonicalPumpPoolPda}=require('@pump-fun/pump-sdk');
const {PUMP_AMM_SDK}=require('@pump-fun/pump-sdk/swap');

export function initialFeeShareholders(sharing, creator) {
  if (sharing.adminRevoked || !sharing.admin.equals(creator)) throw new Error('Fee sharing is controlled by another authority or already finalized');
  if (sharing.version !== 2 || sharing.shareholders.length !== 1 ||
      !sharing.shareholders[0].address.equals(creator) || Number(sharing.shareholders[0].shareBps) !== 10000)
    throw new Error('Fee sharing has unexpected shareholders; manual review required');
  return [sharing.shareholders[0].address];
}

export function payoutComputeBudget(kind, priorityFee=0.0005) {
  if (!['setup_shares','claim'].includes(kind)) return [];
  const units=kind==='claim'?100_000:300_000;
  const lamports=Math.round(priorityFee*1_000_000_000);
  if (!Number.isSafeInteger(lamports) || lamports<0) throw new Error('Invalid payout priority fee');
  const price=(BigInt(lamports)*1_000_000n+BigInt(units)-1n)/BigInt(units);
  return [ComputeBudgetProgram.setComputeUnitLimit({units}),...(price>0n?[ComputeBudgetProgram.setComputeUnitPrice({microLamports:price})]:[])];
}

export function createService(config,store,wallets,{fetchImpl=fetch,connection:rawConnection=new Connection(config.RPC_URL,'confirmed'),sender:providedSender=null}={}) {
  const limits=createPayoutLimits(config,fetchImpl,rawConnection);
  const connection=limits.rpc;
  const sdk=new OnlinePumpSdk(connection);
  const payer=wallets.snapshot().wallets[0]?.keypair;
  if (!payer) throw new Error('Wallet 1 is required for payouts');
  let claimSender=providedSender;
  const sender=()=>claimSender??(claimSender=createHeliusSender(config,fetchImpl,rawConnection));
  const personal=new PublicKey(config.PROJECT_VAULT);
  const getMint=m=>{ const r=store.get(m); if(!r) throw new Error('Mint not registered'); return r; };

  async function verifyRouting(mint) {
    const r=getMint(mint), key=new PublicKey(mint);
    const curveInfo=await connection.getAccountInfo(bondingCurvePda(key),'confirmed');
    const shareInfo=await connection.getAccountInfo(feeSharingConfigPda(key),'confirmed');
    if(!curveInfo || !shareInfo) throw new Error('Pump fee sharing is not configured');
    const curve=PUMP_SDK.decodeBondingCurve(curveInfo), sharing=PUMP_SDK.decodeSharingConfig(shareInfo);
    if(!['11111111111111111111111111111111','So11111111111111111111111111111111111111112'].includes(curve.quoteMint.toBase58())) throw new Error('Only SOL-paired mints are supported');
    if(!curve.creator.equals(feeSharingConfigPda(key)) || !sharing.mint.equals(key) || sharing.shareholders.length!==1 ||
       !sharing.shareholders[0].address.equals(new PublicKey(r.vault)) || Number(sharing.shareholders[0].shareBps)!==10000 || !sharing.adminRevoked)
      throw new Error('Fee sharing must irrevocably route 100% to the game vault');
    if (curve.complete) {
      const poolInfo=await connection.getAccountInfo(canonicalPumpPoolPda(key),'confirmed');
      if (!poolInfo || !PUMP_AMM_SDK.decodePool(poolInfo).coinCreator.equals(feeSharingConfigPda(key))) throw new Error('PumpSwap pool is not routed to the game vault');
    }
    return true;
  }

  async function validateMint(mint) {
    const key=new PublicKey(mint);
    const info=await connection.getAccountInfo(bondingCurvePda(key),'confirmed');
    if (!info) throw new Error('Pump bonding curve not found');
    const curve=PUMP_SDK.decodeBondingCurve(info);
    if (!curve.creator.equals(payer.publicKey) && !curve.creator.equals(feeSharingConfigPda(key))) throw new Error('Mint creator is not wallet 1');
    if (!['11111111111111111111111111111111','So11111111111111111111111111111111111111112'].includes(curve.quoteMint.toBase58())) throw new Error('Only SOL-paired mints are supported');
    return curve;
  }

  async function setup(mint) {
    const r=getMint(mint), key=new PublicKey(mint);
    if (r.status==='active' || r.status==='paused') return store.publicMint(mint);
    const curveInfo=await connection.getAccountInfo(bondingCurvePda(key),'confirmed');
    if (!curveInfo) throw new Error('Pump bonding curve not found');
    const curve=PUMP_SDK.decodeBondingCurve(curveInfo);
    if (!curve.creator.equals(payer.publicKey) && !curve.creator.equals(feeSharingConfigPda(key))) throw new Error('Mint creator is not wallet 1');
    if (!['11111111111111111111111111111111','So11111111111111111111111111111111111111112'].includes(curve.quoteMint.toBase58())) throw new Error('Only SOL-paired mints are supported');
    let shareInfo=await connection.getAccountInfo(feeSharingConfigPda(key),'confirmed');
    const poolKey=curve.complete?canonicalPumpPoolPda(key):null;
    const poolInfo=poolKey?await connection.getAccountInfo(poolKey,'confirmed'):null;
    if (curve.complete && !poolInfo) throw new Error('Graduated mint has no canonical PumpSwap pool yet');
    const pool=poolInfo?PUMP_AMM_SDK.decodePool(poolInfo):null;
    if (!shareInfo) {
      const ix=await PUMP_SDK.createFeeSharingConfig({creator:payer.publicKey,mint:key,pool:poolKey});
      const sweep=await PUMP_SDK.sweepCreatorFeeInstruction({payer:payer.publicKey,mint:key,creator:payer.publicKey,quoteMint:curve.quoteMint});
      const tx=store.db.prepare("SELECT * FROM transfers WHERE mint=? AND kind='setup_create' ORDER BY id DESC LIMIT 1").get(mint);
      const id=tx?.id??store.event(mint,'setup_create',r.vault,0n,'planned');
      const poolSweep=pool?await PUMP_SDK.sweepPoolCreatorFeeInstruction({payer:payer.publicKey,mint:key,coinCreator:pool.coinCreator,quoteMint:curve.quoteMint}):null;
      await prepareAndSend(id,[sweep,...(poolSweep?[poolSweep]:[]),ix],[]);
      shareInfo=await connection.getAccountInfo(feeSharingConfigPda(key),'confirmed');
      if (!shareInfo) throw new Error('Fee sharing config not visible after create');
    }
    const sharing=PUMP_SDK.decodeSharingConfig(shareInfo);
    if (!sharing.mint.equals(key)) throw new Error('Fee sharing config mint mismatch');
    if (sharing.shareholders.length===1 && sharing.shareholders[0].address.equals(new PublicKey(r.vault)) && Number(sharing.shareholders[0].shareBps)===10000 && sharing.adminRevoked) {
      store.activate(mint,null); return store.publicMint(mint);
    }
    const currentShareholders=initialFeeShareholders(sharing,payer.publicKey);
    const ix=await PUMP_SDK.updateFeeSharesV2({authority:payer.publicKey,mint:key,currentShareholders,newShareholders:[{address:new PublicKey(r.vault),shareBps:10000}],quoteMint:curve.quoteMint,bondingCurveComplete:curve.complete});
    const sweep=await PUMP_SDK.sweepCreatorFeeInstruction({payer:payer.publicKey,mint:key,creator:feeSharingConfigPda(key),quoteMint:curve.quoteMint});
    const tx=store.db.prepare("SELECT * FROM transfers WHERE mint=? AND kind='setup_shares' ORDER BY id DESC LIMIT 1").get(mint);
    const id=tx?.id??store.event(mint,'setup_shares',r.vault,0n,'planned');
    const poolSweep=pool?await PUMP_SDK.sweepPoolCreatorFeeInstruction({payer:payer.publicKey,mint:key,coinCreator:pool.coinCreator,quoteMint:curve.quoteMint}):null;
    await prepareAndSend(id,[sweep,...(poolSweep?[poolSweep]:[]),ix],[]);
    await verifyRouting(mint);
    store.activate(mint,store.tx(id).signature);
    return store.publicMint(mint);
  }

  async function activate(mint,signature) {
    await verifyRouting(mint);
    if(signature) { const tx=await connection.getTransaction(signature,{maxSupportedTransactionVersion:0}); if(!tx || tx.meta?.err) throw new Error('Setup signature is not confirmed'); }
    store.activate(mint,signature??null);
    return store.publicMint(mint);
  }

  async function marketCap(mint) {
    const url=`https://api.dexscreener.com/tokens/v1/solana/${mint}`;
    const response=await limits.request('dex',url,{signal:AbortSignal.timeout(10000)});
    return selectMarketCap(await response.json(),mint);
  }

  async function prepareAndSend(id,instructions,signers) {
    let row=store.tx(id);
    let priorSignature=null;
    if(row.status==='confirmed') return row;
    if(row.status==='unknown') throw Object.assign(new Error('Transaction outcome unknown; manual reconciliation required'),{permanent:true});
    if(row.status==='failed') {
      priorSignature=row.signature;
      const status=(await connection.getSignatureStatuses([row.signature],{searchTransactionHistory:true})).value[0];
      if(!status?.err) throw Object.assign(new Error('Failed transaction is not conclusively failed on chain'),{permanent:true});
      const attempts=store.db.prepare('SELECT COUNT(*) AS count FROM payout_attempts WHERE transfer_id=?').get(id).count;
      if(attempts>=5) throw Object.assign(new Error('Five confirmed failed transaction attempts; review required'),{permanent:true});
      if(['personal','callout','empty'].includes(row.kind)) {
        const balance=await connection.getBalance(new PublicKey(getMint(row.mint).vault),'confirmed');
        if(BigInt(balance)<BigInt(row.amount)) throw new Error('Game vault balance is below retry amount');
      }
      store.db.prepare("UPDATE transfers SET status='planned',signature=NULL,signed_tx=NULL,last_valid_height=NULL,error=NULL WHERE id=?").run(id);
      row=store.tx(id);
    }
    if(row.status==='planned') {
      const block=await connection.getLatestBlockhash('confirmed');
      const compute=payoutComputeBudget(row.kind,config.PRIORITY_FEE??0.0005);
      const tx=new VersionedTransaction(new TransactionMessage({payerKey:payer.publicKey,recentBlockhash:block.blockhash,instructions:[...compute,...instructions]}).compileToV0Message());
      const prepared=row.kind==='claim'
        ? await sender().prepare(tx,[payer,...signers],config.PAYOUT_SENDER_TIP_SOL??0.00001)
        : (tx.sign([payer,...signers]),{signed:tx.serialize(),signature:bs58.encode(tx.signatures[0])});
      const {signature}=prepared;
      if(signature===priorSignature || store.db.prepare('SELECT 1 FROM payout_attempts WHERE signature=?').get(signature)) throw new Error('Fresh blockhash not yet available for retry');
      store.db.transaction(() => {
        const changed=store.db.prepare("UPDATE transfers SET signature=?,signed_tx=?,last_valid_height=?,status='signed' WHERE id=? AND status='planned'").run(signature,Buffer.from(prepared.signed),block.lastValidBlockHeight,id).changes;
        if(changed!==1) throw new Error('Another worker signed this transaction');
        store.recordAttempt(id,signature,Buffer.from(prepared.signed),block.lastValidBlockHeight);
      })();
      row=store.tx(id);
    }
    if(row.status==='signed' || row.status==='submitted') {
      const existing=await connection.getSignatureStatuses([row.signature],{searchTransactionHistory:true});
      const status=existing.value[0];
      if(status?.err) { store.db.prepare("UPDATE transfers SET status='failed',error=? WHERE id=?").run(JSON.stringify(status.err),id); store.attemptStatus(row.signature,'failed',JSON.stringify(status.err)); throw new Error('Transaction failed'); }
      if(!status || !['confirmed','finalized'].includes(status.confirmationStatus)) {
        if(await connection.getBlockHeight('confirmed')>row.last_valid_height) { store.db.prepare("UPDATE transfers SET status='unknown',error='Blockhash expired; inspect signature before retry' WHERE id=?").run(id); throw new Error('Transaction outcome unknown'); }
        if(Date.now()-row.last_broadcast_at>=15000) {
          if(row.kind==='claim') await sender().send(row.signed_tx,row.signature);
          else await connection.sendRawTransaction(row.signed_tx,{skipPreflight:false,maxRetries:2});
          store.db.prepare("UPDATE transfers SET status='submitted',last_broadcast_at=? WHERE id=?").run(Date.now(),id);
          store.attemptStatus(row.signature,'submitted');
        }
        throw new Error('Transaction awaiting confirmation');
      }
      store.db.prepare("UPDATE transfers SET status='confirmed',confirmed_at=COALESCE(confirmed_at,?),error=NULL WHERE id=?").run(Date.now(),id);
      store.attemptStatus(row.signature,'confirmed');
    }
    return store.tx(id);
  }

  async function reconcilePending() {
    const after=Number(store.db.prepare("SELECT value FROM control WHERE key='reconcile_cursor'").get()?.value??0);
    const rows=store.pendingTxPage(after,10);
    if(!rows.length) return;
    store.db.prepare("INSERT INTO control(key,value) VALUES('reconcile_cursor',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(rows.at(-1).id));
    const statuses=(await connection.getSignatureStatuses(rows.map(row=>row.signature),{searchTransactionHistory:true})).value;
    const height=rows.some((row,index)=>row.status!=='unknown'&&!statuses[index])?await connection.getBlockHeight('confirmed'):null;
    for (const [index,row] of rows.entries()) {
      const status=statuses[index];
      store.db.prepare('UPDATE transfers SET last_reconciled_at=? WHERE id=?').run(Date.now(),row.id);
      if(status?.err) { store.db.prepare("UPDATE transfers SET status='failed',error=? WHERE id=?").run(JSON.stringify(status.err),row.id); store.attemptStatus(row.signature,'failed',JSON.stringify(status.err)); continue; }
      if(status && ['confirmed','finalized'].includes(status.confirmationStatus)) { store.db.prepare("UPDATE transfers SET status='confirmed',confirmed_at=COALESCE(confirmed_at,?),error=NULL WHERE id=?").run(Date.now(),row.id); store.attemptStatus(row.signature,'confirmed'); continue; }
      if(row.status==='unknown') continue;
      if(height>row.last_valid_height) { store.db.prepare("UPDATE transfers SET status='unknown',error='Blockhash expired; manual reconciliation required' WHERE id=?").run(row.id); store.attemptStatus(row.signature,'unknown'); continue; }
      if(Date.now()-row.last_broadcast_at>=15000) {
        if(row.kind==='claim') await sender().send(row.signed_tx,row.signature).catch(()=>{});
        else await connection.sendRawTransaction(row.signed_tx,{skipPreflight:false,maxRetries:2}).catch(()=>{});
        store.db.prepare('UPDATE transfers SET last_broadcast_at=? WHERE id=?').run(Date.now(),row.id);
      }
    }
  }

  async function transfer(id,mint,recipient,amount) {
    const row=store.tx(id);
    const ix=SystemProgram.transfer({fromPubkey:new PublicKey(getMint(mint).vault),toPubkey:new PublicKey(recipient),lamports:BigInt(amount)});
    return prepareAndSend(id,[ix],[store.signer(mint)]);
  }

  async function applyTransfer(id) {
    const row=store.tx(id); if(row.status!=='confirmed'||row.applied) return;
    store.db.transaction(()=>{
      const current=store.tx(id); if(current.applied) return;
      if(current.kind==='personal') store.subtractPersonalDue(current.mint,current.amount);
      else if(['callout','empty'].includes(current.kind)) store.spendWindow(current.mint,current.window_end,current.amount);
      store.db.prepare('UPDATE transfers SET applied=1 WHERE id=?').run(id);
    })();
  }

  async function settlePersonal(mint) {
    const r=getMint(mint), due=BigInt(r.personal_due); if(!due) return true;
    let row=store.db.prepare("SELECT * FROM transfers WHERE mint=? AND kind='personal' AND applied=0 AND status!='void' ORDER BY id LIMIT 1").get(mint);
    if(row?.status==='unknown') throw Object.assign(new Error('Project transfer outcome unknown'),{permanent:true});
    const recipient=await connection.getAccountInfo(personal,'confirmed');
    if(!recipient && BigInt(row?.amount??due)<BigInt(await connection.getMinimumBalanceForRentExemption(0,'confirmed'))) return false;
    if(!row) row=store.tx(store.event(mint,'personal',personal.toBase58(),due,'planned'));
    await transfer(row.id,mint,personal.toBase58(),BigInt(row.amount));
    await applyTransfer(row.id);
    return true;
  }

  async function claim(mint) {
    const r=getMint(mint); await verifyRouting(mint);
    let row=store.db.prepare("SELECT * FROM transfers WHERE mint=? AND kind='claim' AND applied=0 AND status!='failed' ORDER BY id LIMIT 1").get(mint);
    if(!row) {
      const mc=await marketCap(mint);
      row=store.tx(store.event(mint,'claim',r.vault,0n,'planned',{marketCap:mc.marketCap,pairAddress:mc.pairAddress,windowStart:r.last_claim_end,windowEnd:r.next_claim}));
    }
    const instructions=row.status==='planned'?(await sdk.buildDistributeCreatorFeesInstructions(new PublicKey(mint),{payer:payer.publicKey})).instructions:[];
    if (instructions.length || row.status!=='planned') await prepareAndSend(row.id,instructions,[]);
    else { store.db.prepare("UPDATE transfers SET status='confirmed',applied=1,amount='0' WHERE id=?").run(row.id); store.claimDone(mint); return; }
    row=store.tx(row.id);
    if(row.status==='confirmed' && !row.applied) {
      const tx=await connection.getTransaction(row.signature,{maxSupportedTransactionVersion:0,commitment:'confirmed'});
      if(!tx?.meta || tx.meta.err) throw new Error('Claim transaction metadata unavailable');
      const keys=tx.transaction.message.staticAccountKeys.map(k=>k.toBase58());
      const index=keys.indexOf(r.vault); if(index<0) throw new Error('Vault absent from claim transaction');
      const gained=BigInt(tx.meta.postBalances[index])-BigInt(tx.meta.preBalances[index]);
      if(gained<0n) throw new Error('Invalid claim balance delta');
      const portions=splitLamports(gained,gameBps(row.market_cap));
      store.db.transaction(()=>{
        if(store.tx(row.id).applied) return;
        store.addPool(mint,portions.game); store.addPersonalDue(mint,portions.personal);
        store.db.prepare('UPDATE transfers SET amount=?,game_amount=?,project_amount=?,confirmed_at=?,applied=1 WHERE id=?').run(gained.toString(),portions.game.toString(),portions.personal.toString(),tx.blockTime?tx.blockTime*1000:row.confirmed_at??Date.now(),row.id);
        store.claimDone(mint);
      })();
    }
    await settlePersonal(mint);
  }

  async function payout(mint) {
    const r=getMint(mint), start=r.last_payout_end, end=r.next_payout;
    if(r.last_claim_end<end) throw new Error('Claims have not reached payout window');
    const unsettledClaim=store.db.prepare("SELECT id FROM transfers WHERE mint=? AND kind='claim' AND applied=0 AND status!='failed' AND created_at<=? LIMIT 1").get(mint,end);
    if(unsettledClaim) {
      const claim=store.tx(unsettledClaim.id);
      if(claim.status==='unknown') throw Object.assign(new Error('Claim outcome unknown; manual reconciliation required before payout window'),{permanent:true});
      throw new Error('Claim awaiting reconciliation before payout window');
    }
    const window=store.reserveWindow(mint,start,end);
    const pool=BigInt(window.reserved_lamports);
    if(!pool) { store.closeWindow(mint,end); store.payoutDone(mint,end); return; }
    if(!store.covered(start,end)) {
      let cursor='', seen=new Set(), complete=false;
      while (!complete) {
        const url=new URL(`https://api.pumpfomo.com/v1/pump/coins/${mint}/callouts`);
        url.searchParams.set('limit','100');
        if(cursor) url.searchParams.set('cursor',cursor);
        const response=await limits.request('pumpfomo',url,{headers:{Authorization:`Bearer ${config.PUMPFOMO_API_KEY}`},signal:AbortSignal.timeout(15000)});
        const body=await response.json();
        const data=body?.data;
        if(!Array.isArray(data?.callouts) || typeof data?.nextPageToken!=='string' || !Number.isFinite(Date.parse(body?.meta?.fetchedAt))) throw new Error('Invalid PumpFomo callout response');
        if(Date.parse(body.meta.fetchedAt)<end) throw new Error('PumpFomo callout snapshot predates payout window');
        for(const item of data.callouts) {
          if(item.coinMint!==mint || !Number.isSafeInteger(item.createdAt) || !item.calloutId) continue;
          if(item.createdAt<start) { complete=true; continue; }
          if(item.createdAt>=end) continue;
          try { new PublicKey(item.userId); store.addCallout(item.calloutId,mint,item.userId,item.createdAt); } catch { /* not a Solana wallet */ }
        }
        if(!data.nextPageToken) complete=true;
        else if(!complete) {
          if(seen.has(data.nextPageToken)) throw new Error('PumpFomo callout pagination loop');
          seen.add(data.nextPageToken); cursor=data.nextPageToken;
        }
      }
      store.addCoverage(start,end,'pumpfomo');
    }
    let rows=store.payoutRows(mint,start,end);
    if(rows.some(row=>row.status==='void')) {
      if(rows.some(row=>row.status!=='void' || row.applied)) throw new Error('Partially voided payout requires manual review');
      store.carryWindow(mint,end); store.payoutDone(mint,end); return;
    }
    if(!rows.length) {
      const wallets=store.wallets(mint,start,end).filter(wallet=>wallet!==r.vault);
      if(wallets.length && pool<BigInt(wallets.length)) { store.carryWindow(mint,end); store.payoutDone(mint,end); return; }
      const shares=wallets.length?equalShares(pool,wallets):[{wallet:personal.toBase58(),lamports:pool}];
      const rent=BigInt(await connection.getMinimumBalanceForRentExemption(0,'confirmed'));
      for(const share of shares) {
        if(share.lamports>=rent) continue;
        if(!await connection.getAccountInfo(new PublicKey(share.wallet),'confirmed')) {
          store.carryWindow(mint,end); store.payoutDone(mint,end); return;
        }
      }
      const kind=wallets.length?'callout':'empty';
      store.db.transaction(()=>{ for(const share of shares) store.event(mint,kind,share.wallet,share.lamports,'planned',{windowStart:start,windowEnd:end}); })();
      rows=store.payoutRows(mint,start,end);
    }
    for(const row of rows) {
      if(row.status==='unknown') throw new Error('Uncertain payout requires review');
      await transfer(row.id,mint,row.recipient,BigInt(row.amount));
      await applyTransfer(row.id);
    }
    store.closeWindow(mint,end);
    store.payoutDone(mint,end);
  }

  async function runJob(job) {
    const r=getMint(job.mint);
    if(job.kind==='setup') { if(r.status==='pending') await setup(job.mint); return; }
    if(r.status!=='active') return;
    if(job.kind==='claim') { if(r.next_claim===job.window_end) await claim(job.mint); return; }
    if(job.kind==='payout') { if(r.next_payout===job.window_end) await payout(job.mint); return; }
    if(job.kind==='project') {
      if(await settlePersonal(job.mint)===false) throw Object.assign(new Error('Project transfer below recipient rent minimum; waiting for more fees'),{permanent:true});
      return;
    }
    throw new Error('Unknown payout job kind');
  }
  return {setup,validateMint,activate,verifyRouting,marketCap,claim,payout,runJob,reconcilePending,limits};
}
