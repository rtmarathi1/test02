'use strict';
/* NSE trading calendar — static holiday list (capital-market segment) + optional overrides.
   Source: NSE circular CMTR71775 (2026 list, cross-checked with public calendars) — VERIFY
   every December when the exchange publishes the next year's circular.
   The list is seeded into the `holidays` table on first run; a data/holidays.json file
   ([{date:'YYYY-MM-DD', name:'…'}]) is merged on top for local overrides/corrections. */
const fs = require('fs');
const path = require('path');

const NSE_HOLIDAYS_2026 = [
  ['2026-01-15', 'Municipal Corporation Election (Maharashtra)'],
  ['2026-01-26', 'Republic Day'],
  ['2026-03-03', 'Holi'],
  ['2026-03-26', 'Shri Ram Navami'],
  ['2026-03-31', 'Shri Mahavir Jayanti'],
  ['2026-04-03', 'Good Friday'],
  ['2026-04-14', 'Dr. Baba Saheb Ambedkar Jayanti'],
  ['2026-05-01', 'Maharashtra Day'],
  ['2026-05-28', 'Bakri Eid'],
  ['2026-06-26', 'Moharram'],
  ['2026-09-14', 'Ganesh Chaturthi'],
  ['2026-10-02', 'Mahatma Gandhi Jayanti'],
  ['2026-10-20', 'Dussehra'],
  ['2026-11-10', 'Diwali-Balipratipada'],
  ['2026-11-24', 'Prakash Gurpurb Sri Guru Nanak Dev'],
  ['2026-12-25', 'Christmas'],
];

function istDateParts(d = new Date()){
  // accept a Date, an ISO date string 'YYYY-MM-DD' (treated as noon IST), or epoch ms
  if(typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)) d = new Date(d + 'T06:30:00Z');
  else if(typeof d === 'number') d = new Date(d);
  const f = new Intl.DateTimeFormat('en-CA', {timeZone:'Asia/Kolkata', year:'numeric', month:'2-digit', day:'2-digit', weekday:'short', hour:'2-digit', minute:'2-digit', hour12:false});
  const p = f.formatToParts(d);
  const g = t => (p.find(x=>x.type===t)||{}).value;
  const wd = g('weekday');
  const minutes = parseInt(g('hour'),10)*60 + parseInt(g('minute'),10);
  return {date: g('year') + '-' + g('month') + '-' + g('day'), wd, minutes};
}

class Calendar {
  constructor(db, dataDir){
    this.db = db; this.dataDir = dataDir;
    this._holidays = null;      // date -> name (built from db + override file)
    this._builtAt = 0;
  }
  /** insert the static list into the holidays table once; merge a local override file */
  seed(){
    const n = this.db.get('select count(*) as c from holidays').c;
    if(n === 0){
      const ins = this.db.raw.prepare('insert or replace into holidays (date, name, source) values (?,?,?)');
      this.db.exec('begin');
      for(const [date, name] of NSE_HOLIDAYS_2026) ins.run(date, name, 'NSE circular (static seed)');
      this.db.exec('commit');
    }
    // local override file always (re)applies — it wins over the static seed
    try{
      const file = path.join(this.dataDir || '.', 'holidays.json');
      if(fs.existsSync(file)){
        const extra = JSON.parse(fs.readFileSync(file, 'utf8'));
        const ins = this.db.raw.prepare('insert or replace into holidays (date, name, source) values (?,?,?)');
        for(const e of (Array.isArray(extra) ? extra : [])) if(e && e.date) ins.run(String(e.date), String(e.name||'override'), 'holidays.json override');
      }
    }catch(e){ /* a broken override file must not stop the platform */ }
    this._holidays = null;
  }
  _build(){
    const now = Date.now();
    if(this._holidays && now - this._builtAt < 60000) return this._holidays;
    this._holidays = new Map();
    for(const r of this.db.all('select date, name from holidays')) this._holidays.set(r.date, r.name);
    this._builtAt = now;
  }
  isHoliday(dateStr){ this._build(); return this._holidays.has(dateStr); }
  holidayName(dateStr){ this._build(); return this._holidays.get(dateStr) || ''; }
  /** dateStr YYYY-MM-DD (IST) · returns {date, wd, minutes} */
  istDate(d = new Date()){ return istDateParts(d); }
  /** true when the NSE equity session runs that day (weekday + not in the holiday list) */
  isTradingDay(d = new Date()){
    const {date, wd} = istDateParts(d);
    return !['Sat','Sun'].includes(wd) && !this.isHoliday(date);
  }
  /** NSE continuous session window (09:15–15:30 IST) on a trading day */
  marketOpen(d = new Date()){
    const {wd, minutes} = istDateParts(d);
    if(['Sat','Sun'].includes(wd)) return false;
    if(!this.isTradingDay(d)) return false;
    return minutes >= 555 && minutes < 930;
  }
  /** upcoming non-trading days (holidays this week) for the UI */
  upcoming(limit = 8){
    this._build();
    const today = istDateParts().date;
    return [...this._holidays.keys()].filter(d=>d >= today).sort().slice(0, limit)
      .map(d=>({date:d, name:this._holidays.get(d)}));
  }
}
module.exports = {Calendar, NSE_HOLIDAYS_2026, istDateParts};
