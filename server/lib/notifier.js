'use strict';
/* Outbound Alert Notifier (v11 Task 3) — encrypted outbound alert destinations.
   Users configure Telegram (Bot Token + Chat ID), Discord (Webhook URL) or a custom
   HMAC-signed HTTPS webhook. Destination secrets are stored ENCRYPTED at rest
   (AES-256-GCM via auth.encSecret), returned only MASKED on read, and never leak
   into the ops console (/admin strips *_enc via jsonSafe).

   Structured dispatch events (the six v11 hooks):
     order.filled · order.rejected · runner.token_expired · perf_guard.paused ·
     kill_switch.activated · eod.reconciled

   The custom webhook variant signs its requests exactly like the INBOUND
   TradingView receiver does (server/lib/webhooks.js): X-AlgoHub-Timestamp,
   X-AlgoHub-Nonce, X-AlgoHub-Signature = HMAC-SHA256(`${timestamp}.${nonce}.${rawBody}`). */
const crypto = require('crypto');
const {encSecret, decSecret} = require('./auth');

const KINDS = ['telegram', 'discord', 'webhook'];
/* the v11 dispatch events a channel can subscribe to ('*' = all) */
const EVENTS = ['order.filled', 'order.rejected', 'runner.token_expired', 'perf_guard.paused',
                'kill_switch.activated', 'eod.reconciled'];

function maskSecretTail(s){
  const t = String(s || '');
  if(t.length <= 4) return '••••';
  return t.slice(0, 2) + '••••' + t.slice(-2);
}
/** masked, read-safe view of a destination — the ONLY shape that ever leaves the server */
function maskDest(kind, dest){
  try{
    if(kind === 'telegram'){
      return {chatId: String(dest.chatId || ''), botToken: maskSecretTail(dest.botToken), host: 'api.telegram.org'};
    }
    if(kind === 'discord'){
      let host = '', pathTail = '';
      try{ const u = new URL(dest.webhookUrl || ''); host = u.host; pathTail = '…' + u.pathname.slice(-6); }catch(e){ host = 'invalid-url'; }
      return {webhookUrl: 'https://' + host + pathTail, host};
    }
    if(kind === 'webhook'){
      let host = '', pathTail = '';
      try{ const u = new URL(dest.url || ''); host = u.host; pathTail = '…' + u.pathname.slice(-6); }catch(e){ host = 'invalid-url'; }
      return {url: 'https://' + host + pathTail, host, secret: maskSecretTail(dest.secret), hasSecret: !!dest.secret};
    }
    return {};
  }catch(e){ return {}; }
}

/** destination validation — honest 422s, never a silently-broken channel */
function validateDest(kind, dest){
  const errs = [];
  if(!dest || typeof dest !== 'object') return ['destination object is required'];
  if(kind === 'telegram'){
    if(!String(dest.botToken || '').trim()) errs.push('telegram.botToken is required (from @BotFather)');
    else if(!/^\d{6,}:[A-Za-z0-9_-]{20,}$/.test(String(dest.botToken).trim())) errs.push('telegram.botToken does not look like a BotFather token (digits:token)');
    if(!String(dest.chatId || '').trim()) errs.push('telegram.chatId is required (numeric id or @channelname)');
  } else if(kind === 'discord'){
    if(!/^https:\/\/(canary\.|ptb\.)?discord(app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+$/.test(String(dest.webhookUrl || '').trim()))
      errs.push('discord.webhookUrl must be a discord.com/api/webhooks/… URL from the channel’s “Integrations” panel');
  } else if(kind === 'webhook'){
    if(!/^https:\/\/.+/.test(String(dest.url || '').trim())) errs.push('webhook.url must be an https:// URL (plaintext http would leak the alert stream)');
    if(dest.secret != null && String(dest.secret).length < 16) errs.push('webhook.secret must be ≥ 16 characters when provided');
  } else {
    errs.push('kind must be one of: ' + KINDS.join(', '));
  }
  return errs;
}

class Notifier {
  constructor(db, audit, errors){
    this.db = db; this.audit = audit; this.errors = errors || null;
    this.timeoutMs = 8000;
  }

  /* ---------------- channel CRUD ---------------- */
  channels(){
    const rows = this.db.all('select * from notification_channels order by created_at');
    return rows.map(r => this._maskRow(r));
  }
  channel(id){
    const r = this.db.get('select * from notification_channels where id=?', id);
    return r ? this._maskRow(r) : null;
  }
  _maskRow(r){
    const dest = decSecret(r.dest_enc) || {};
    return {id: r.id, kind: r.kind, label: r.label, events: r.events, active: !!r.active,
            createdAt: r.created_at, lastTestAt: r.last_test_at, lastTestOk: r.last_test_ok == null ? null : !!r.last_test_ok,
            dest: maskDest(r.kind, dest)};
  }
  addChannel({kind, label, dest, events}, by){
    kind = String(kind || '').toLowerCase();
    if(!KINDS.includes(kind)){ const e = new Error('kind must be one of: ' + KINDS.join(', ')); e.status = 400; e.code = 'INVALID_KIND'; throw e; }
    const errs = validateDest(kind, dest);
    if(errs.length){ const e = new Error(errs.join(' · ')); e.status = 422; e.code = 'INVALID_DESTINATION'; throw e; }
    const evList = this._normalizeEvents(events);
    const id = 'nc_' + crypto.randomBytes(5).toString('hex');
    this.db.run(`insert into notification_channels (id, kind, label, dest_enc, events, active, created_at)
                 values (?,?,?,?,?,1,?)`, id, kind, String(label || kind).slice(0, 80), encSecret(dest),
                 evList, new Date().toISOString());
    this.audit.record(by || 'system', 'notifier.channel.created', id + ' (' + kind + ')', '', 'events ' + evList);
    return this.channel(id);
  }
  updateChannel(id, patch, by){
    const row = this.db.get('select * from notification_channels where id=?', id);
    if(!row){ const e = new Error('no such channel'); e.status = 404; e.code = 'NO_CHANNEL'; throw e; }
    const dest = decSecret(row.dest_enc) || {};
    const kind = row.kind;
    const nextDest = {...dest};
    if(patch && patch.dest){
      for(const [k, v] of Object.entries(patch.dest)) if(v != null && String(v) !== '') nextDest[k] = v;
      const errs = validateDest(kind, nextDest);
      if(errs.length){ const e = new Error(errs.join(' · ')); e.status = 422; e.code = 'INVALID_DESTINATION'; throw e; }
    }
    const label = patch.label != null ? String(patch.label).slice(0, 80) : row.label;
    const events = patch.events != null ? this._normalizeEvents(patch.events) : row.events;
    const active = patch.active != null ? (patch.active ? 1 : 0) : row.active;
    this.db.run(`update notification_channels set label=?, dest_enc=?, events=?, active=? where id=?`,
      label, encSecret(nextDest), events, active, id);
    this.audit.record(by || 'system', 'notifier.channel.updated', id + ' (' + kind + ')', '', 'events ' + events);
    return this.channel(id);
  }
  removeChannel(id, by){
    const row = this.db.get('select * from notification_channels where id=?', id);
    if(!row) return false;
    this.db.run('delete from notification_channels where id=?', id);
    this.audit.record(by || 'system', 'notifier.channel.removed', id + ' (' + row.kind + ')', '', '');
    return true;
  }
  _normalizeEvents(events){
    if(events == null || (Array.isArray(events) && !events.length)) return '*';
    if(String(events) === '*') return '*';
    const list = (Array.isArray(events) ? events : String(events).split(',')).map(e => String(e).trim()).filter(Boolean);
    const valid = list.filter(e => EVENTS.includes(e));
    if(!valid.length) return '*';
    return valid.join(',');
  }

  /* ---------------- transport ---------------- */
  async _post(url, body, headers, timeoutMs){
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs || this.timeoutMs);
    try{
      const res = await globalThis.fetch(url, {method: 'POST', headers: {'Content-Type': 'application/json', ...(headers || {})},
        body: JSON.stringify(body), signal: ctrl.signal});
      const text = (await res.text()).slice(0, 300);
      if(!res.ok) throw new Error('HTTP ' + res.status + ': ' + text);
      return {ok: true, status: res.status, body: text};
    } finally { clearTimeout(t); }
  }
  async _send(kind, dest, title, body, startedAt){
    if(kind === 'telegram'){
      return this._post('https://api.telegram.org/bot' + String(dest.botToken).trim() + '/sendMessage',
        {chat_id: String(dest.chatId).trim(), text: '*' + title + '*\n' + body, parse_mode: 'Markdown',
         disable_web_page_preview: true});
    }
    if(kind === 'discord'){
      return this._post(String(dest.webhookUrl).trim(), {username: 'AlgoHub', content: '**' + title + '**\n' + body.slice(0, 1800)});
    }
    if(kind === 'webhook'){
      const payload = {event: {title, body}, ts: new Date().toISOString(), latencyMs: startedAt ? Date.now() - startedAt : null};
      const raw = JSON.stringify(payload);
      const ts = Math.floor(Date.now() / 1000);
      const nonce = crypto.randomBytes(8).toString('hex');
      const sig = crypto.createHmac('sha256', String(dest.secret)).update(ts + '.' + nonce + '.' + raw).digest('hex');
      return this._post(String(dest.url).trim(), payload,
        {'X-AlgoHub-Timestamp': String(ts), 'X-AlgoHub-Nonce': nonce, 'X-AlgoHub-Signature': sig});
    }
    throw new Error('unsupported channel kind: ' + kind);
  }

  /* ---------------- test + dispatch ---------------- */
  async testChannel(id, by){
    const row = this.db.get('select * from notification_channels where id=?', id);
    if(!row){ const e = new Error('no such channel'); e.status = 404; e.code = 'NO_CHANNEL'; throw e; }
    const dest = decSecret(row.dest_enc) || {};
    const startedAt = Date.now();
    let ok = false, detail = '';
    try{
      const r = await this._send(row.kind, dest, 'AlgoHub test alert', 'Channel “' + (row.label || row.kind) + '” is wired correctly — this is a one-off test dispatch.', startedAt);
      ok = !!r.ok; detail = 'HTTP ' + r.status;
    }catch(e){ ok = false; detail = String(e.message || e).slice(0, 200); }
    this.db.run('update notification_channels set last_test_at=?, last_test_ok=? where id=?', new Date().toISOString(), ok ? 1 : 0, id);
    this.audit.record(by || 'system', 'notifier.channel.test', id + ' (' + row.kind + ')', '', ok ? 'delivered (' + detail + ')' : 'FAILED: ' + detail);
    return {ok, detail, channel: this.channel(id)};
  }
  /** dispatch ONE structured event to every active channel subscribed to it. Never throws —
      notification failures must never break trading paths; errors land in the ops console. */
  async dispatch(event, payload = {}){
    let rows = [];
    try{ rows = this.db.all(`select * from notification_channels where active=1`); }catch(e){ return {sent: 0, failed: 0}; }
    const startedAt = Date.now();
    const title = String(payload.title || event);
    const body = String(payload.body || JSON.stringify(payload).slice(0, 1500));
    let sent = 0, failed = 0;
    for(const row of rows){
      const evs = String(row.events || '*');
      if(evs !== '*' && !evs.split(',').includes(event)) continue;
      try{
        const dest = decSecret(row.dest_enc) || {};
        await this._send(row.kind, dest, title, body, startedAt);
        sent++;
      }catch(e){
        failed++;
        if(this.errors) this.errors.record('notifier.' + row.kind, String(e.message || e).slice(0, 200), event);
      }
    }
    if(sent || failed) {
      try{ this.audit.record('notifier', 'notifier.dispatched', event, '', sent + ' delivered · ' + failed + ' failed'); }catch(e){}
    }
    return {sent, failed};
  }
}

module.exports = {Notifier, KINDS, EVENTS, maskDest, validateDest};
