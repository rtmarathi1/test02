'use strict';
/* Central error recorder — feeds the Admin console. Every caught failure on the server
   (API 500s, feed failures, broker errors, engine errors, process-level crashes) lands
   here, deduplicated by scope+message with a running count, so the admin sees ONE row
   per recurring problem instead of a flood. Capped table; never throws. */
const crypto = require('crypto');
const CAP = 800;

class ErrorLog {
  constructor(db){
    this.db = db;
    db.exec(`create table if not exists errors (
      id text primary key, scope text not null, message text not null, detail text,
      count integer not null default 1, first_at text not null, last_at text not null, ack integer not null default 0)`);
    this.ring = [];   // last 100 in order, for live tailing
  }
  _key(scope, message){ return 'e_' + crypto.createHash('sha256').update(scope + '|' + message).digest('hex').slice(0, 16); }
  record(scope, message, detail = ''){
    try{
      scope = String(scope || 'general').slice(0, 60);
      message = String(message || 'unknown').slice(0, 300);
      detail = String(detail || '').slice(0, 600);
      const id = this._key(scope, message);
      const now = new Date().toISOString();
      const ex = this.db.get('select count, detail from errors where id=?', id);
      if(ex){
        this.db.run(`update errors set count=count+1, last_at=?, detail=? where id=?`, now, detail || ex.detail, id);
        const r = this.ring.find(x=>x.id===id); if(r) r.count = ex.count + 1;
      } else {
        this.db.run(`insert into errors (id, scope, message, detail, count, first_at, last_at) values (?,?,?,?,1,?,?)`,
          id, scope, message, detail, now, now);
        this.db.run(`delete from errors where id not in (select id from errors order by last_at desc limit ?)`, CAP);
        this.ring.push({id, scope, message, count: 1, last_at: now});
        if(this.ring.length > 100) this.ring.shift();
      }
      return id;
    }catch(e){ return null; }   // the recorder must never become the failure
  }
  list(limit = 200, includeAck = false){
    return this.db.all(`select * from errors ${includeAck ? '' : 'where ack=0'} order by count desc, last_at desc limit ?`, limit);
  }
  ack(id){ this.db.run(`update errors set ack=1 where id=?`, id); return {ok:true}; }
  clear(){ this.db.run(`delete from errors`); this.ring = []; return {ok:true}; }
  counts(){
    const r = this.db.get(`select count(*) as total, coalesce(sum(count),0) as occurrences from errors where ack=0`);
    return {total: r.total, occurrences: r.occurrences};
  }
}
module.exports = {ErrorLog};
