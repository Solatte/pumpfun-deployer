// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import Database from 'better-sqlite3';
import { Keypair } from '@solana/web3.js';

export function openStore(dir, encryptionKey) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'deployer.sqlite');
  const db = new Database(file);
  fs.chmodSync(file, 0o600);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.exec(`CREATE TABLE IF NOT EXISTS mints (
    mint TEXT PRIMARY KEY, vault TEXT NOT NULL UNIQUE, secret BLOB NOT NULL,
    status TEXT NOT NULL, claim_interval INTEGER NOT NULL, payout_interval INTEGER NOT NULL,
    activated_at INTEGER, next_claim INTEGER, claim_retry_at INTEGER NOT NULL DEFAULT 0, last_claim_end INTEGER, next_payout INTEGER, last_payout_end INTEGER,
    pool_lamports TEXT NOT NULL DEFAULT '0', personal_due TEXT NOT NULL DEFAULT '0',
    setup_signature TEXT, error TEXT, setup_retry_at INTEGER NOT NULL DEFAULT 0, payout_retry_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS callouts (
    id TEXT PRIMARY KEY, mint TEXT NOT NULL, wallet TEXT NOT NULL, at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS callouts_window ON callouts(mint,at);
  CREATE TABLE IF NOT EXISTS coverage (
    start_at INTEGER NOT NULL, end_at INTEGER, kind TEXT NOT NULL, PRIMARY KEY(start_at,kind)
  );
  CREATE TABLE IF NOT EXISTS transfers (
    id INTEGER PRIMARY KEY AUTOINCREMENT, mint TEXT NOT NULL, kind TEXT NOT NULL,
    recipient TEXT, amount TEXT NOT NULL, signature TEXT, signed_tx BLOB,
    last_valid_height INTEGER, status TEXT NOT NULL, window_start INTEGER, window_end INTEGER,
    market_cap REAL, pair_address TEXT, game_amount TEXT, project_amount TEXT, error TEXT, created_at INTEGER NOT NULL,
    applied INTEGER NOT NULL DEFAULT 0,
    UNIQUE(mint,kind,recipient,window_start,window_end)
  );
  CREATE INDEX IF NOT EXISTS transfers_mint ON transfers(mint,id);
  CREATE TABLE IF NOT EXISTS payout_windows (
    mint TEXT NOT NULL, start_at INTEGER NOT NULL, end_at INTEGER NOT NULL,
    reserved_lamports TEXT NOT NULL, remaining_lamports TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'reserved', created_at INTEGER NOT NULL,
    PRIMARY KEY(mint,end_at)
  );
  CREATE TABLE IF NOT EXISTS payout_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, mint TEXT NOT NULL, kind TEXT NOT NULL,
    window_end INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'queued',
    next_attempt_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    lease_token TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
    last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    UNIQUE(mint,kind,window_end)
  );
  CREATE INDEX IF NOT EXISTS payout_jobs_ready ON payout_jobs(state,next_attempt_at,id);
  CREATE TABLE IF NOT EXISTS payout_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, transfer_id INTEGER NOT NULL,
    signature TEXT NOT NULL UNIQUE, signed_tx BLOB NOT NULL,
    last_valid_height INTEGER NOT NULL, status TEXT NOT NULL,
    error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS control (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  const mintColumns = db.pragma('table_info(mints)');
  if (!mintColumns.some(column => column.name === 'setup_retry_at')) db.exec('ALTER TABLE mints ADD COLUMN setup_retry_at INTEGER NOT NULL DEFAULT 0');
  if (!mintColumns.some(column => column.name === 'claim_retry_at')) db.exec('ALTER TABLE mints ADD COLUMN claim_retry_at INTEGER NOT NULL DEFAULT 0');
  if (!mintColumns.some(column => column.name === 'last_claim_end')) db.exec('ALTER TABLE mints ADD COLUMN last_claim_end INTEGER');
  const transferColumns = db.pragma('table_info(transfers)');
  if (!transferColumns.some(column => column.name === 'game_amount')) db.exec('ALTER TABLE transfers ADD COLUMN game_amount TEXT');
  if (!transferColumns.some(column => column.name === 'project_amount')) db.exec('ALTER TABLE transfers ADD COLUMN project_amount TEXT');
  if (!transferColumns.some(column => column.name === 'confirmed_at')) db.exec('ALTER TABLE transfers ADD COLUMN confirmed_at INTEGER');
  if (!transferColumns.some(column => column.name === 'last_broadcast_at')) db.exec('ALTER TABLE transfers ADD COLUMN last_broadcast_at INTEGER NOT NULL DEFAULT 0');
  if (!transferColumns.some(column => column.name === 'last_reconciled_at')) db.exec('ALTER TABLE transfers ADD COLUMN last_reconciled_at INTEGER NOT NULL DEFAULT 0');
  db.exec("UPDATE transfers SET confirmed_at=created_at WHERE kind='claim' AND applied=1 AND confirmed_at IS NULL");
  db.prepare("INSERT OR IGNORE INTO control(key,value) VALUES('enrollment_started_at',?)").run(String(Date.now()));
  const key = Buffer.from(encryptionKey, 'hex');
  const encrypt = plain => { const iv=randomBytes(12); const c=createCipheriv('aes-256-gcm',key,iv); return Buffer.concat([iv,c.update(plain),c.final(),c.getAuthTag()]); };
  const decrypt = blob => { const d=createDecipheriv('aes-256-gcm',key,blob.subarray(0,12)); d.setAuthTag(blob.subarray(-16)); return Buffer.concat([d.update(blob.subarray(12,-16)),d.final()]); };
  const get = mint => db.prepare('SELECT * FROM mints WHERE mint=?').get(mint);
  return {
    db, get, enrollmentStartedAt() { return Number(db.prepare("SELECT value FROM control WHERE key='enrollment_started_at'").get().value); },
    publicMint(mint) { const r=get(mint); if (!r) return null; const {secret,...safe}=r; return safe; },
    register(mint, claimInterval, payoutInterval) {
      const old=get(mint);
      if (old) {
        if (old.claim_interval !== claimInterval || old.payout_interval !== payoutInterval) throw new Error('Mint already registered with different intervals');
        return this.publicMint(mint);
      }
      const wallet=Keypair.generate();
      db.prepare(`INSERT INTO mints(mint,vault,secret,status,claim_interval,payout_interval,created_at) VALUES(?,?,?,'pending',?,?,?)`)
        .run(mint,wallet.publicKey.toBase58(),encrypt(wallet.secretKey),claimInterval,payoutInterval,Date.now());
      return this.publicMint(mint);
    },
    signer(mint) { const r=get(mint); if (!r) throw new Error('Unknown mint'); const kp=Keypair.fromSecretKey(decrypt(r.secret)); if (kp.publicKey.toBase58()!==r.vault) throw new Error('Corrupt wallet'); return kp; },
    activate(mint, signature) { const now=Date.now(); db.transaction(()=>{
      const prior=get(mint);
      db.prepare(`UPDATE mints SET status='active', activated_at=COALESCE(activated_at,?), next_claim=COALESCE(next_claim,?+claim_interval*60000), last_claim_end=COALESCE(last_claim_end,?), next_payout=COALESCE(next_payout,?+payout_interval*60000), last_payout_end=COALESCE(last_payout_end,?), setup_signature=COALESCE(?,setup_signature) WHERE mint=?`).run(now,now,now,now,now,signature,mint);
      if(signature&&!prior.setup_signature) db.prepare("INSERT INTO transfers(mint,kind,recipient,amount,signature,status,applied,created_at) VALUES(?,?,?,'0',?,'confirmed',1,?)").run(mint,'setup',prior.vault,signature,now);
    })(); },
    pending() { return db.prepare("SELECT mint FROM mints WHERE status='pending' AND setup_retry_at<=? ORDER BY created_at LIMIT 1").get(Date.now()); },
    setError(mint,error) { db.prepare('UPDATE mints SET error=?,setup_retry_at=? WHERE mint=?').run(error,error?Date.now()+60_000:0,mint); },
    setStatus(mint,status) { return db.prepare('UPDATE mints SET status=? WHERE mint=?').run(status,mint).changes; },
    setIntervals(mint,claim,payout) { return db.prepare('UPDATE mints SET claim_interval=?,payout_interval=?,next_claim=?,next_payout=? WHERE mint=?').run(claim,payout,Date.now()+claim*60000,Date.now()+payout*60000,mint).changes; },
    due(kind,now) { return db.prepare(`SELECT * FROM mints WHERE status='active' AND ${kind==='claim'?'next_claim':'next_payout'}<=? ${kind==='payout'?'AND payout_retry_at<=?':'AND claim_retry_at<=?'} ORDER BY ${kind==='claim'?'next_claim':'next_payout'} LIMIT 1`).get(now,now); },
    addCallout(id,mint,wallet,at) { db.prepare('INSERT OR IGNORE INTO callouts(id,mint,wallet,at) VALUES(?,?,?,?)').run(id,mint,wallet,at); },
    wallets(mint,start,end) { return db.prepare('SELECT DISTINCT wallet FROM callouts WHERE mint=? AND at>=? AND at<? ORDER BY wallet').all(mint,start,end).map(r=>r.wallet); },
    addCoverage(start,end,kind='stream') { db.prepare('INSERT OR REPLACE INTO coverage(start_at,end_at,kind) VALUES(?,?,?)').run(start,end,kind); },
    covered(start,end) { const spans=db.prepare("SELECT start_at,end_at FROM coverage WHERE kind='pumpfomo' AND start_at<? AND end_at>? ORDER BY start_at").all(end,start); let cursor=start; for(const s of spans) { if(s.start_at>cursor) return false; cursor=Math.max(cursor,s.end_at); if(cursor>=end) return true; } return false; },
    setCursor(id) { db.prepare("INSERT INTO control(key,value) VALUES('event_id',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(id); },
    cursor() { return db.prepare("SELECT value FROM control WHERE key='event_id'").get()?.value; },
    event(mint,kind,recipient,amount,status,extra={}) { const info=db.prepare(`INSERT INTO transfers(mint,kind,recipient,amount,status,window_start,window_end,market_cap,pair_address,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`).run(mint,kind,recipient,amount.toString(),status,extra.windowStart??null,extra.windowEnd??null,extra.marketCap??null,extra.pairAddress??null,Date.now()); return Number(info.lastInsertRowid); },
    tx(id) { return db.prepare('SELECT * FROM transfers WHERE id=?').get(id); },
    payoutTx(mint,kind,recipient,start,end) { return db.prepare('SELECT * FROM transfers WHERE mint=? AND kind=? AND recipient=? AND window_start=? AND window_end=?').get(mint,kind,recipient,start,end); },
    payoutRows(mint,start,end) { return db.prepare("SELECT * FROM transfers WHERE mint=? AND kind IN ('callout','empty') AND window_start=? AND window_end=? ORDER BY recipient").all(mint,start,end); },
    pendingTxs() { return db.prepare("SELECT * FROM transfers WHERE status IN ('signed','submitted','unknown') ORDER BY id LIMIT 100").all(); },
    pendingTxPage(after=0, limit=10, now=Date.now()) {
      const cutoff=now-60000;
      let rows=db.prepare("SELECT * FROM transfers WHERE status IN ('signed','submitted','unknown') AND (status!='unknown' OR last_reconciled_at<=?) AND id>? ORDER BY id LIMIT ?").all(cutoff,after,limit);
      if (!rows.length && after) rows=db.prepare("SELECT * FROM transfers WHERE status IN ('signed','submitted','unknown') AND (status!='unknown' OR last_reconciled_at<=?) ORDER BY id LIMIT ?").all(cutoff,limit);
      return rows;
    },
    enqueueDue(now=Date.now()) {
      const insert=db.prepare("INSERT OR IGNORE INTO payout_jobs(mint,kind,window_end,next_attempt_at,created_at,updated_at) VALUES(?,?,?,?,?,?)");
      return db.transaction(() => {
        db.prepare("UPDATE payout_jobs SET state='complete',last_error=NULL,lease_token=NULL,lease_until=0,updated_at=? WHERE kind='claim' AND state IN ('queued','blocked') AND window_end<(SELECT next_claim FROM mints WHERE mint=payout_jobs.mint)").run(now);
        db.prepare("UPDATE payout_jobs SET state='complete',last_error=NULL,lease_token=NULL,lease_until=0,updated_at=? WHERE kind='payout' AND state IN ('queued','blocked') AND window_end<(SELECT next_payout FROM mints WHERE mint=payout_jobs.mint)").run(now);
        for (const row of db.prepare("SELECT mint FROM mints WHERE status='pending' AND setup_retry_at<=?").all(now)) insert.run(row.mint,'setup',0,now,now,now);
        for (const row of db.prepare("SELECT mint,next_claim FROM mints WHERE status='active' AND next_claim<=? AND claim_retry_at<=?").all(now,now)) insert.run(row.mint,'claim',row.next_claim,now,now,now);
        for (const row of db.prepare("SELECT mint,next_payout FROM mints WHERE status='active' AND next_payout<=? AND payout_retry_at<=?").all(now,now)) insert.run(row.mint,'payout',row.next_payout,now,now,now);
        for (const row of db.prepare("SELECT mint FROM mints WHERE status='active' AND personal_due!='0'").all()) {
          db.prepare(`INSERT INTO payout_jobs(mint,kind,window_end,next_attempt_at,created_at,updated_at) VALUES(?,'project',0,?,?,?)
            ON CONFLICT(mint,kind,window_end) DO UPDATE SET state='queued',next_attempt_at=excluded.next_attempt_at,updated_at=excluded.updated_at
            WHERE payout_jobs.state='complete'`).run(row.mint,now,now,now);
        }
      })();
    },
    leaseJob(now=Date.now(), leaseMs=120000) {
      return db.transaction(() => {
        db.prepare("UPDATE payout_jobs SET state='queued',lease_token=NULL,lease_until=0 WHERE state='leased' AND lease_until<=?").run(now);
        const row=db.prepare(`SELECT j.* FROM payout_jobs j WHERE j.state='queued' AND j.next_attempt_at<=?
          AND NOT EXISTS(SELECT 1 FROM payout_jobs x WHERE x.mint=j.mint AND x.state='leased' AND x.lease_until>?)
          ORDER BY CASE j.kind WHEN 'setup' THEN 0 WHEN 'claim' THEN 1 WHEN 'project' THEN 2 ELSE 3 END,j.next_attempt_at,j.id LIMIT 1`).get(now,now);
        if (!row) return null;
        const token=randomBytes(16).toString('hex');
        db.prepare("UPDATE payout_jobs SET state='leased',lease_token=?,lease_until=?,attempts=attempts+1,updated_at=? WHERE id=?").run(token,now+leaseMs,now,row.id);
        return {...row,lease_token:token,attempts:row.attempts+1};
      })();
    },
    heartbeatJob(id,token,leaseMs=120000) { return db.prepare("UPDATE payout_jobs SET lease_until=? WHERE id=? AND lease_token=? AND state='leased'").run(Date.now()+leaseMs,id,token).changes===1; },
    finishJob(id,token) { return db.prepare("UPDATE payout_jobs SET state='complete',lease_token=NULL,lease_until=0,last_error=NULL,updated_at=? WHERE id=? AND lease_token=? AND state='leased'").run(Date.now(),id,token).changes===1; },
    retryJob(id,token,error,nextAt,blocked=false) { return db.prepare("UPDATE payout_jobs SET state=?,lease_token=NULL,lease_until=0,last_error=?,next_attempt_at=?,updated_at=? WHERE id=? AND lease_token=? AND state='leased'").run(blocked?'blocked':'queued',error,nextAt,Date.now(),id,token).changes===1; },
    wakeJob(mint,kind) { db.prepare("UPDATE payout_jobs SET state='queued',next_attempt_at=0,last_error=NULL WHERE mint=? AND kind=? AND state='blocked'").run(mint,kind); },
    wakeProviderJobs(mint) { db.prepare("UPDATE payout_jobs SET state='queued',next_attempt_at=0,last_error=NULL WHERE mint=? AND state='blocked' AND (last_error LIKE '%HTTP 401%' OR last_error LIKE '%HTTP 402%' OR last_error LIKE '%HTTP 403%' OR last_error LIKE '% 401 %' OR last_error LIKE '% 402 %' OR last_error LIKE '% 403 %')").run(mint); },
    queueStatus(mint=null) {
      const where=mint?'WHERE mint=?':''; const args=mint?[mint]:[];
      const jobs=db.prepare(`SELECT id,mint,kind,window_end,state,next_attempt_at,attempts,last_error FROM payout_jobs ${where} ORDER BY id DESC LIMIT 100`).all(...args);
      const summary=db.prepare("SELECT state,COUNT(*) AS count,MIN(next_attempt_at) AS oldest_due FROM payout_jobs WHERE state!='complete' GROUP BY state").all();
      return {depth:summary.reduce((sum,row)=>sum+row.count,0),oldestDueAt:(db.prepare("SELECT MIN(next_attempt_at) AS at FROM payout_jobs WHERE state='queued'").get()).at,summary,jobs};
    },
    paymentStatus(mint) { return db.prepare("SELECT id,kind,recipient,amount,status,signature,error,window_end FROM transfers WHERE mint=? AND applied=0 AND kind IN ('personal','callout','empty') ORDER BY id DESC LIMIT 50").all(mint); },
    window(mint,end) { return db.prepare('SELECT * FROM payout_windows WHERE mint=? AND end_at=?').get(mint,end); },
    reserveWindow(mint,start,end) {
      return db.transaction(() => {
        const prior=this.window(mint,end); if(prior) return prior;
        const r=get(mint); const pool=BigInt(r.pool_lamports);
        const late=(db.prepare("SELECT game_amount FROM transfers WHERE mint=? AND kind='claim' AND applied=1 AND confirmed_at>? AND game_amount IS NOT NULL").all(mint,end)).reduce((sum,row)=>sum+BigInt(row.game_amount),0n);
        const amount=pool>late?pool-late:0n;
        this.subtractPool(mint,amount);
        db.prepare("INSERT INTO payout_windows(mint,start_at,end_at,reserved_lamports,remaining_lamports,created_at) VALUES(?,?,?,?,?,?)").run(mint,start,end,amount.toString(),amount.toString(),Date.now());
        return this.window(mint,end);
      })();
    },
    spendWindow(mint,end,amount) { const row=this.window(mint,end); const left=BigInt(row.remaining_lamports)-BigInt(amount); if(left<0n) throw new Error('Window underflow'); db.prepare('UPDATE payout_windows SET remaining_lamports=? WHERE mint=? AND end_at=?').run(left.toString(),mint,end); },
    carryWindow(mint,end) { db.transaction(() => { const row=this.window(mint,end); if(row.state==='carried') return; this.addPool(mint,BigInt(row.remaining_lamports)); db.prepare("UPDATE payout_windows SET remaining_lamports='0',state='carried' WHERE mint=? AND end_at=?").run(mint,end); })(); },
    closeWindow(mint,end) { db.prepare("UPDATE payout_windows SET state='complete' WHERE mint=? AND end_at=? AND state='reserved'").run(mint,end); },
    recordAttempt(id,signature,signed,height) { db.prepare("INSERT INTO payout_attempts(transfer_id,signature,signed_tx,last_valid_height,status,created_at,updated_at) VALUES(?,?,?,?,'signed',?,?)").run(id,signature,signed,height,Date.now(),Date.now()); },
    attemptStatus(signature,status,error=null) { db.prepare('UPDATE payout_attempts SET status=?,error=?,updated_at=? WHERE signature=?').run(status,error,Date.now(),signature); },
    personalDueMints() { return db.prepare("SELECT mint FROM mints WHERE status='active' AND personal_due!='0'").all().map(row=>row.mint); },
    transactions(mint,limit,before) { return db.prepare('SELECT id,mint,kind,recipient,amount,signature,status,window_start,window_end,market_cap,pair_address,game_amount,project_amount,error,created_at FROM transfers WHERE mint=? AND id<? ORDER BY id DESC LIMIT ?').all(mint,before,limit); },
    addPool(mint,amount) { const r=get(mint); db.prepare('UPDATE mints SET pool_lamports=? WHERE mint=?').run((BigInt(r.pool_lamports)+BigInt(amount)).toString(),mint); },
    subtractPool(mint,amount) { const r=get(mint); const n=BigInt(r.pool_lamports)-BigInt(amount); if(n<0n) throw new Error('Pool underflow'); db.prepare('UPDATE mints SET pool_lamports=? WHERE mint=?').run(n.toString(),mint); },
    addPersonalDue(mint,amount) { const r=get(mint); db.prepare('UPDATE mints SET personal_due=? WHERE mint=?').run((BigInt(r.personal_due)+BigInt(amount)).toString(),mint); },
    subtractPersonalDue(mint,amount) { const r=get(mint); const n=BigInt(r.personal_due)-BigInt(amount); if(n<0n) throw new Error('Personal underflow'); db.prepare('UPDATE mints SET personal_due=? WHERE mint=?').run(n.toString(),mint); },
    claimLater(mint) { db.prepare('UPDATE mints SET claim_retry_at=? WHERE mint=?').run(Date.now()+60_000,mint); },
    claimDone(mint) { const r=get(mint); db.prepare('UPDATE mints SET last_claim_end=?,next_claim=?,claim_retry_at=0 WHERE mint=?').run(r.next_claim,r.next_claim+r.claim_interval*60000,mint); db.prepare("UPDATE payout_jobs SET state='queued',next_attempt_at=0,last_error=NULL,updated_at=? WHERE mint=? AND kind='payout' AND state='blocked' AND last_error LIKE 'Claim outcome unknown;%'").run(Date.now(),mint); db.prepare("UPDATE payout_jobs SET state='queued',next_attempt_at=0,last_error=NULL,updated_at=? WHERE mint=? AND kind='project' AND state='blocked' AND last_error LIKE 'Project transfer below recipient rent minimum;%'").run(Date.now(),mint); },
    payoutLater(mint) { db.prepare('UPDATE mints SET payout_retry_at=? WHERE mint=?').run(Date.now()+60_000,mint); },
    payoutDone(mint,end) { const r=get(mint); db.prepare('UPDATE mints SET last_payout_end=?,next_payout=?,payout_retry_at=0 WHERE mint=?').run(end,end+r.payout_interval*60000,mint); }
  };
}
