// @ts-nocheck
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const positive = (value, fallback) => Number.isFinite(value) && value > 0 ? value : fallback;

export class ProviderError extends Error {
  constructor(provider, status, retryAfterMs, message) {
    super(message ?? `${provider} HTTP ${status}`);
    this.provider=provider; this.status=status; this.retryAfterMs=retryAfterMs;
  }
  get permanent() { return [401,402,403].includes(this.status); }
}

export function retryAfterMs(headers, now=Date.now()) {
  const raw=headers?.get?.('retry-after');
  if (!raw) return 0;
  const seconds=Number(raw);
  return Number.isFinite(seconds) ? Math.max(0,seconds*1000) : Math.max(0,Date.parse(raw)-now) || 0;
}

export class RateGate {
  constructor(requestsPerSecond, now=()=>Date.now(), wait=sleep) {
    this.spacing=1000/positive(requestsPerSecond,1); this.now=now; this.wait=wait;
    this.next=0; this.cooldown=0;
  }
  async acquire() {
    const at=Math.max(this.now(),this.next,this.cooldown);
    this.next=at+this.spacing;
    if(at>this.now()) await this.wait(at-this.now());
    while(this.cooldown>this.now()) await this.wait(this.cooldown-this.now());
  }
  delay(ms) { this.cooldown=Math.max(this.cooldown,this.now()+Math.max(0,ms)); }
}

export function createPayoutLimits(config, fetchImpl=fetch, connection) {
  const gates={
    dex:new RateGate(config.PAYOUT_DEX_RPS??5),
    pumpfomo:new RateGate(config.PAYOUT_PUMPFOMO_RPS??1),
    rpc:new RateGate(config.PAYOUT_RPC_RPS??2)
  };
  async function request(provider,url,options) {
    const gate=gates[provider]; await gate.acquire();
    const response=await fetchImpl(url,options);
    if(response.status===429) gate.delay(retryAfterMs(response.headers)||1000);
    if(provider==='pumpfomo' && Number(response.headers?.get?.('ratelimit-remaining'))===0) {
      const reset=Number(response.headers.get('ratelimit-reset'));
      if(Number.isFinite(reset) && reset>0) gate.delay(reset>1e10?reset-Date.now():reset>1e9?reset*1000-Date.now():reset*1000);
    }
    if(!response.ok) throw new ProviderError(provider,response.status,retryAfterMs(response.headers),`${provider} HTTP ${response.status}`);
    return response;
  }
  const rpc=new Proxy(connection,{
    get(target,key) {
      const value=target[key];
      if(typeof value!=='function') return value;
      if(!/^(get|send|simulate|confirm|requestAirdrop)/.test(String(key))) return value.bind(target);
      return async (...args) => {
        await gates.rpc.acquire();
        try { return await value.apply(target,args); }
        catch(error) {
          const message=String(error?.message??error);
          const status=Number(error?.status)||Number(error?.code)||Number(message.match(/\b(401|402|403|429|500|502|503|504)\b/)?.[1]);
          if(status===429 || /rate.limit/i.test(message)) {
            gates.rpc.delay(1000);
            throw new ProviderError('rpc',429,1000,message);
          }
          if([401,402,403,500,502,503,504].includes(status)) throw new ProviderError('rpc',status,0,`rpc HTTP ${status}: ${message}`);
          throw error;
        }
      };
    }
  });
  return {request,rpc,gates};
}

export function retryDelay(error, attempts, random=Math.random) {
  if(error?.permanent) return null;
  if(error?.retryAfterMs) return Math.max(1000,error.retryAfterMs*(1+random()*0.25));
  const base=Math.min(300000,1000*2**Math.min(attempts,8));
  return Math.max(1000,Math.min(300000,base*(0.75+random()*0.5)));
}
