// @ts-nocheck
import { retryDelay } from './payout-limits.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function createPayoutWorker(config, store, service, {now=()=>Date.now(), random=Math.random}={}) {
  const workers=config.PAYOUT_WORKERS??2;
  let active=0, reconciling=false, stopped=false, ready=true;
  const inFlight=new Set();

  async function reconcile() {
    if(reconciling) return;
    reconciling=true;
    try { await service.reconcilePending(); }
    catch(error) { console.error('Payout reconciliation:', error); }
    finally { reconciling=false; }
  }
  async function run(job) {
    const heartbeat=setInterval(() => store.heartbeatJob(job.id,job.lease_token),15000);
    try {
      await service.runJob(job);
      store.db.prepare('UPDATE mints SET error=NULL WHERE mint=?').run(job.mint);
      store.finishJob(job.id,job.lease_token);
    } catch(error) {
      const message=error instanceof Error?error.message:String(error);
      const delay=/awaiting confirmation/i.test(message)?2000
        :/Claim awaiting reconciliation before payout window/i.test(message)?5000
        :/Claims have not reached payout window/i.test(message)?30000
        :/No usable Pump SOL market cap|Ambiguous Pump market cap/i.test(message)?60000
        :/snapshot predates payout window/i.test(message)?5000
        :retryDelay(error,job.attempts,random);
      const blocked=delay===null || /outcome unknown|review required/i.test(message);
      store.retryJob(job.id,job.lease_token,message,blocked?0:now()+delay,blocked);
      store.db.prepare('UPDATE mints SET error=? WHERE mint=?').run(message,job.mint);
    } finally { clearInterval(heartbeat); }
  }
  function dispatch() {
    if(stopped || !ready) return;
    try {
      store.enqueueDue(now());
      while(active<workers) {
        const job=store.leaseJob(now());
        if(!job) break;
        active++;
        const promise=run(job).catch(error=>console.error('Payout job:',error)).finally(()=>{active--;inFlight.delete(promise);});
        inFlight.add(promise);
      }
    } catch(error) {
      console.error('Payout dispatcher:',error);
    }
  }
  return {
    dispatch,reconcile,
    async drain() { while(inFlight.size) await Promise.allSettled([...inFlight]); },
    start() {
      ready=false;
      void reconcile().finally(()=>{ready=true;dispatch();});
      const poll=setInterval(dispatch,1000); poll.unref();
      const check=setInterval(()=>void reconcile(),5000); check.unref();
      return () => { stopped=true; clearInterval(poll); clearInterval(check); };
    }
  };
}
