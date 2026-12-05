'use strict';
/* Append-only, hash-chained audit store (§9.4 audit_log): hash = sha256(prev_hash + record) */
const crypto = require('crypto');
class Audit {
  constructor(db){
    this.db = db;
    const row = db.get(`select coalesce(max(id),0) as n, coalesce((select hash from audit order by id desc limit 1),'GENESIS-0a4f') as h from audit`);
    this.tail = row.h;
  }
  record(actor, action, subject, before, after, meta){
    const ts = new Date().toISOString();
    const hasMeta = meta && typeof meta === 'object' && Object.keys(meta).length > 0;
    const recOf = () => {
      const rec = {ts, actor, action, subject, before: before==null?'':String(before), after: after==null?'':String(after)};
      if(hasMeta) rec.meta = meta;             // SEBI order trail is part of the hash chain
      return JSON.stringify(rec);
    };
    this.db.exec('begin exclusive');
    try{
      const tailRow = this.db.get(`select coalesce((select hash from audit order by id desc limit 1),'GENESIS-0a4f') as h`);
      const hash = crypto.createHash('sha256').update(tailRow.h + recOf()).digest('hex');
      if(hasMeta){
        const {algo_id, strategy_id, strategy_version, regime_state} = meta;
        this.db.run(`insert into audit (ts,actor,action,subject,before,after,prev_hash,hash,meta,algo_id,strategy_id,strategy_version,regime_state)
          values (?,?,?,?,?,?,?,?,?,?,?,?,?)`, ts, actor, action, subject, before==null?'':String(before), after==null?'':String(after), tailRow.h, hash,
          JSON.stringify(meta), String(algo_id||''), String(strategy_id||''), strategy_version==null?null:Number(strategy_version), String(regime_state||''));
      } else {
        this.db.run(`insert into audit (ts, actor, action, subject, before, after, prev_hash, hash) values (?,?,?,?,?,?,?,?)`,
          ts, actor, action, subject, before==null?'':String(before), after==null?'':String(after), tailRow.h, hash);
      }
      this.db.exec('commit');
      this.tail = hash;
      return hash;
    }catch(e){
      this.db.exec('rollback'); throw e;
    }
  }
  list(limit=200){
    return this.db.all(`select * from audit order by id desc limit ?`, limit)
      .map(r=>{
        /* consistent contract with verify(): meta arrives parsed (SEBI order trail —
           algo_id / strategy / regime / request+response), not as a JSON string */
        if(r.meta){ try{ const m = JSON.parse(r.meta); if(m && typeof m === 'object') r.meta = m; }catch(e){ /* keep raw */ } }
        return r;
      });
  }
  /** recompute the whole chain; returns {ok, count, brokenAt?} */
  verify(){
    let prev = 'GENESIS-0a4f';
    const rows = this.db.all(`select * from audit order by id asc`);
    for(let i=0;i<rows.length;i++){
      const r = rows[i];
      const rec = {ts:r.ts, actor:r.actor, action:r.action, subject:r.subject, before:r.before, after:r.after};
      if(r.meta){ try{ const m = JSON.parse(r.meta); if(m && Object.keys(m).length) rec.meta = m; }catch(e){ rec.meta = r.meta; } }
      const h = crypto.createHash('sha256').update(prev + JSON.stringify(rec)).digest('hex');
      if(h !== r.hash || r.prev_hash !== prev) return {ok:false, count:rows.length, brokenAt:r.id};
      prev = h;
    }
    return {ok:true, count:rows.length};
  }
}
module.exports = {Audit};
