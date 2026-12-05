'use strict';
/* Brokers view — page, Connect/OAuth modal, credentials modal and certification modal.
   EXTRACTED from web/app.js so the broker UI lives in one module.

   THE "Authorize via ZERODHA" BUG (fixed here): the old modal rendered its primary
   action button ONCE with the initially-selected broker and only toggled visibility
   on broker change — picking Upstox still showed "Authorize via ZERODHA". The modal
   is now STRICTLY reactive to the selected broker slug: every change re-renders the
   title, the setup instructions, the read-only redirect/callback URL, the minimal
   allowlisted fields and the primary button label:
     · OAuth brokers  → "Authorize via <BROKER_NAME>"
     · direct-token   → "Save Token & Connect" (Dhan Direct / INDmoney)

   METADATA SOURCE: GET /api/brokers/meta — the Python registry
   (engine/algohub_engine/brokers/registry.py) served verbatim through the Node API.
   The module falls back to the embedded mirror below only while the engine has not
   answered yet; either way the slug → redirect URL mapping always matches the server. */
(function(){
  /* offline mirror of registry.py — identical content, tested in tests/server.test.js */
  const FALLBACK_META = {
    'ZERODHA': {slug:'zerodha', name:'Zerodha', label:'Zerodha Kite Connect v3', authMode:'oauth', mppRequired:true,
      docs:'https://kite.trade/docs/connect/v3/',
      fields:[
        {k:'apiKey', label:'API Key', req:true, note:'from your Kite Connect developer app'},
        {k:'apiSecret', label:'API Secret', req:true, secret:true, note:'Kite app secret — used server-side only, to exchange the daily request_token from the redirect'},
        {k:'accessToken', label:'Access Token (daily)', req:false, secret:true, note:'paste directly — or leave empty and use the redirect; valid for one trading day'}],
      setupNote:'Add the Redirect / Callback URL below to your Kite Connect app as the “Postback / Redirect URL”, then Authorize — the daily request_token returns to AlgoHub automatically and is exchanged server-side. AlgoHub never sees your Kite login password or PIN.'},
    'UPSTOX': {slug:'upstox', name:'Upstox', label:'Upstox API v3 (orders) · v2 reads', authMode:'oauth', mppRequired:true,
      docs:'https://upstox.com/developer/api-documentation/',
      fields:[
        {k:'apiKey', label:'App ID / Client ID', req:true, note:'Upstox app client id'},
        {k:'secret', label:'Client Secret', req:true, secret:true, note:'used server-side only, to exchange the auth code from the redirect'},
        {k:'accessToken', label:'Access Token (alternative)', req:false, secret:true, note:'paste directly to skip the redirect; valid until 3:30 AM IST'}],
      setupNote:'Set the Redirect / Callback URL below as the Redirect URL of your Upstox app, then Authorize. The daily token is exchanged server-side and is valid until 3:30 AM IST — no TOTP/PIN ever reaches AlgoHub.'},
    'FYERS': {slug:'fyers', name:'Fyers', label:'FYERS API v3', authMode:'oauth', mppRequired:true,
      docs:'https://myapi.fyers.in/docsv3',
      fields:[
        {k:'appId', label:'App ID', req:true, note:'e.g. XXXXXXXXXX-100'},
        {k:'secret', label:'Secret Key', req:true, secret:true, note:'app secret — hashed into appIdHash server-side'},
        {k:'accessToken', label:'Access Token', req:false, secret:true, note:'paste directly, or leave empty and use the redirect'}],
      setupNote:'Set the Redirect / Callback URL below as the Redirect URL of your FYERS API app (V3), then Authorize — your broker password and PIN stay at the broker.'},
    'DHAN': {slug:'dhan', name:'Dhan', label:'Dhan DhanHQ v2', authMode:'direct', mppRequired:true,
      docs:'https://dhanhq.com/docs/v2/',
      fields:[
        {k:'clientId', label:'Client ID', req:true, note:'your Dhan client id — sent as the client-id header'},
        {k:'accessToken', label:'Access Token (24 h)', req:true, secret:true, note:'issued by the DhanHQ web console (dhanhq.com → DhanHQ Trading APIs → Access token)'}],
      setupNote:'DhanHQ issues a 24 h access token directly from its web console — generate it there and paste it below (direct-token mode). AlgoHub never asks for your Dhan password or OTPs; the token is stored encrypted and never displayed.'},
    'ANGEL ONE': {slug:'angelone', name:'Angel One', label:'Angel One SmartAPI v2', authMode:'oauth', mppRequired:true,
      docs:'https://smartapi.angelone.in/docs/',
      fields:[
        {k:'clientCode', label:'Client Code', req:true, note:'your Angel One client code'},
        {k:'apiKey', label:'API Key (X-PrivateKey)', req:true, secret:true, note:'SmartAPI app private key'},
        {k:'publicIp', label:'Your whitelisted public IP', req:false, note:'sent as X-PublicIP; must match the IP whitelisted at Angel'}],
      setupNote:'Sign in at SmartAPI (your PIN/TOTP stay at the broker) and deliver the daily token through the redirect callback — AlgoHub stores it encrypted and never displays it. Broker PIN/TOTP secrets are never collected.'},
    'GROWW': {slug:'groww', name:'Groww', label:'Groww Trade API v1', authMode:'oauth', mppRequired:true,
      docs:'https://groww.in/trade-api',
      fields:[
        {k:'clientId', label:'Client ID', req:true, note:'your Groww client id'},
        {k:'apiKey', label:'API Key', req:true, note:'from your Groww Trade API app (Settings → Trading APIs)'},
        {k:'apiSecret', label:'API Secret', req:true, secret:true, note:'used server-side only, to exchange the daily token in the OAuth / API-key approval flow'},
        {k:'accessToken', label:'Access Token (daily)', req:false, secret:true, note:'paste directly or deliver via the redirect — valid for the trading day'}],
      setupNote:'Set the Redirect / Callback URL below in your Groww Trade API app, then approve access — the daily API token is exchanged server-side. Your Groww password/TOTP never reach AlgoHub.'},
    'INDMONEY': {slug:'indmoney', name:'INDmoney', label:'INDstocks (INDmoney) Trading API', authMode:'direct', mppRequired:true,
      docs:'https://api-docs.indstocks.com',
      fields:[
        {k:'clientId', label:'Client ID (x-api-key)', req:true, note:'static identifier from the INDstocks API dashboard — token generation itself stays at the broker'},
        {k:'accessToken', label:'Access Token (daily)', req:true, secret:true, note:'from indstocks.com → API trading → access tokens; valid until 07:00 IST tomorrow'}],
      setupNote:'INDstocks issues a daily access token (valid until 07:00 IST next day) from the indstocks.com API-trading dashboard — generate it there and paste it below (direct-token mode). MPIN/TOTP never reach AlgoHub; the token travels encrypted.'},
  };

  const state = { meta:null, metaPromise:null };

  /* fetch the Python registry once per session (invalidateMeta() forces a refetch) */
  function ensureMeta(){
    if(state.meta) return Promise.resolve(state.meta);
    if(!state.metaPromise){
      state.metaPromise = api('GET','/brokers/meta').then(r=>{
        if(r.status===200 && r.body && r.body.brokers && Object.keys(r.body.brokers).length){
          state.meta = r.body;
          return state.meta;
        }
        throw new Error('registry unavailable');
      }).catch(()=>{ state.metaPromise = null; return null; });
    }
    return state.metaPromise;
  }
  function invalidateMeta(){ state.meta = null; state.metaPromise = null; }

  /* sync lookup: registry row when loaded, embedded mirror otherwise */
  function metaOf(bk){
    const all = (state.meta && state.meta.brokers) || null;
    if(all && all[bk]) return all[bk];
    return FALLBACK_META[bk] || {slug:String(bk||'').toLowerCase().replace(/[^a-z0-9]+/g,'-'), name:bk, authMode:'direct',
      label:'', docs:'', fields:[], setupNote:''};
  }
  const brokerNames = () => Object.keys((state.meta && state.meta.brokers) || FALLBACK_META);
  const slugOf = bk => metaOf(bk).slug;
  /* ---------- v9.2: live-origin redirect/callback base ----------
     The displayed URL must ALWAYS match the exact URL the application is running on.
     Order of truth:
       1. PUBLIC_URL (the server tags it publicUrlSource:'env') — an operator pin
       2. window.location.origin — the browser's own live origin (never wrong from
          the user's seat; a header-derived server guess can drift behind a proxy)
       3. the server-provided publicUrl as a last resort (headless contexts)
     Indian brokers additionally require https for live OAuth callbacks — the modal
     warns when the app itself runs on plain http on a non-localhost host. */
  function publicBase(){
    const meta = state.meta || {};
    if(meta.publicUrlSource === 'env' && meta.publicUrl) return String(meta.publicUrl).replace(/\/+$/,'');
    if(typeof window !== 'undefined' && window.location && window.location.origin) return window.location.origin;
    if(meta.publicUrl) return String(meta.publicUrl).replace(/\/+$/,'');
    if(S.publicUrl) return String(S.publicUrl).replace(/\/+$/,'');
    return '';
  }
  function insecureOriginWarning(){
    try{
      if(window.location.protocol === 'http:' && !['localhost','127.0.0.1'].includes(window.location.hostname)){
        return banner('amber','Broker OAuth needs https', 'This AlgoHub is served over plain http on ' + esc(window.location.host) + '. Indian brokers (Zerodha, Upstox, Fyers, Dhan, Angel One, Groww) reject non-https redirect URIs for live OAuth callbacks. Deploy behind an https:// domain and set PUBLIC_URL to it, or complete the daily login by pasting the broker-issued token below.');
      }
    }catch(e){}
    return '';
  }
  /* the EXACT redirect/callback URL for a broker — registry redirectUrl only when it
     genuinely matches the live origin; otherwise the live-origin base wins (v9.2) */
  function redirectUrlFor(bk){
    const m = metaOf(bk);
    const base = publicBase().replace(/\/+$/,'');
    const live = base + '/api/brokers/callback/' + m.slug;
    if(m.redirectUrl && base && String(m.redirectUrl).replace(/\/+$/,'') === live) return m.redirectUrl;
    return live || m.redirectUrl;
  }

  /* ---------- broker field renderer: only the minimal allowed fields ---------- */
  function brokerFieldsHtml(bk){
    const meta = metaOf(bk);
    return (meta.fields||[]).map(f=>'<div class="field"><label class="lbl2">'+esc(f.label)+(f.req?' <span class="dn">*</span>':'')+'</label>'+
      '<input class="inp mono" id="cf-'+esc(f.k)+'" type="'+(f.secret?'password':'text')+'" autocomplete="off" placeholder="'+esc(f.k)+'">'+
      (f.note? '<div class="xs dim">'+esc(f.note)+'</div>':'')+'</div>').join('');
  }

  /* one-click copy with a clipboard-API → textarea fallback (works in headless + http) */
  async function copyText(v, what){
    try{ await navigator.clipboard.writeText(v); }
    catch(e){
      const t = document.createElement('textarea'); t.value = v; t.style.cssText='position:fixed;opacity:0';
      document.body.appendChild(t); t.select(); try{ document.execCommand('copy'); }catch(e2){}
      t.remove();
    }
    toast('ok','Copied',(what||'value')+' copied to the clipboard');
  }

  /* ---------- screen: brokers ---------- */
  async function scrBrokers(){
    await ensureMeta();
    const [r, rd] = await Promise.all([api('GET','/brokers'), api('GET','/brokers/readiness').catch(()=>({body:{rows:[]}}))]);
    S.brokers = r.body.connectors||[];
    const ready = {}; (rd.body.rows||[]).forEach(x=>ready[x.id]=x);
    if(S.egressIp === undefined){ api('GET','/network/egress-ip').then(x=>{ S.egressIp = x.body.ip || null; safeRender(); }).catch(()=>{ S.egressIp = null; }); }
    const tokenChip = ts => ts==='ACTIVE'? '<span class="chip ok"><span class="d"></span>TOKEN ACTIVE</span>'
      : ts==='TOKEN_EXPIRED'? '<span class="chip err"><span class="d"></span>TOKEN_EXPIRED</span>'
      : '<span class="chip warn"><span class="d"></span>'+esc(ts||'PENDING_LOGIN')+'</span>';
    return '<div class="pagehead"><div><h1>Brokers</h1><div class="sub">Your server, your brokers, your keys — credentials are encrypted (AES-256-GCM) and never returned to the UI. Every order is executed by the Python gateway on the engine.</div></div><div class="actions"><button class="btn pri" data-x="connect">'+ic.plus+' Connect a broker</button><button class="btn" data-x="conn-health-all">'+ic.refresh+' Test all (parallel)</button></div></div>'+
    (S.egressIp? '<div class="banner blue"><span class="ic">'+ic.ok+'</span><div class="bd"><b>Static-IP whitelist — your server\'s egress IP is <span class="mono">'+esc(S.egressIp)+'</span></b><div class="sub">Every order API call to Zerodha/Dhan/Angel/Fyers/Upstox originates from this address. Whitelist exactly this IP in each broker\'s API console, then mark the connection “IP verified”. The 2026 SEBI framework rejects order calls from any other address.</div></div></div>'
     : '<div class="banner amber"><span class="ic">'+ic.warn+'</span><div class="bd"><b>Egress IP not detected yet</b><div class="sub">Could not reach the IP-echo service. Find your server\'s public IP manually (curl api.ipify.org from the host) and whitelist it at the broker before LIVE mode.</div></div></div>')+
    '<div class="grid g2 mb14">'+S.brokers.map(b=>{
      const lh = b.last_health? JSON.parse(b.last_health) : {};
      const rd2 = ready[b.id] || {};
      const meta = metaOf(b.broker);
      const topsPct = Math.min(100, Math.round(((rd2.topsUsed||0)/(rd2.topsLimit||10))*100));
      const cert = b.certification || null;   // compact verdict summary from /api/brokers (report text stays server-side)
      const certChip = !b.certified_at? '<span class="chip" title="Run Certify Adapter — the 5-step checklist (session · reads · instrument book · canary · audit)">UNVERIFIED</span>'
        : (cert && cert.ok && !cert.dryRun)? '<span class="chip ok" title="Certified ' + esc(String(b.certified_at).slice(0,19).replace('T',' ')) + ' — full checklist incl. live canary">CERTIFIED</span>'
        : (cert && cert.ok)? '<span class="chip" title="Dry-run passed ' + esc(String(b.certified_at).slice(0,19).replace('T',' ')) + ' — read-only verified; run the full certification for the canary">DRY-RUN OK</span>'
        : '<span class="chip err" title="Last certification attempt failed — open Certify Adapter for the step report">CERT-FAILED</span>';
      return '<div class="card"><div class="flex mb8"><div><div class="b" style="font-size:14px">'+esc(b.broker)+' <span class="mono dim xs">'+esc(b.client_id||'')+'</span></div><div class="xs dim">'+esc(b.label||'')+' · <span class="up">Python gateway</span>'+'</div></div><span style="margin-left:auto" class="flex">'+modeChip(b.mode)+tokenChip(rd2.tokenStatus)+certChip+'</span></div>'+
      /* ---- pre-market readiness strip ---- */
      '<div class="flex wrap mb8" style="gap:6px">'+
        '<span class="chip '+(rd2.ipStatus==='VERIFIED'?'ok':'warn')+'" title="Static-IP whitelist status at the broker (2026 rule)">IP '+(rd2.ipStatus==='VERIFIED'?'VERIFIED':'PENDING')+'</span>'+
        (rd2.detectedEgressIp? '<span class="chip '+(rd2.ipMatch?'ok':'warn')+'" title="This server\'s detected egress IP: '+esc(rd2.detectedEgressIp)+(rd2.registeredStaticIp? ' · registered at broker: '+esc(rd2.registeredStaticIp) : ' · register it under Credentials (publicIp field)')+'">egress '+(rd2.ipMatch? 'MATCH':'MISMATCH')+'</span>':'')+
        '<span class="chip '+(rd2.mpp?'info':'')+'" title="'+(rd2.mpp?'Broker requires price protection: MARKET orders are converted to a LIMIT collar (±0.5%) before submission':'No market-protection collar required for this broker')+'">MPP '+(rd2.mpp?'ON · ±0.5% collar':'OFF')+'</span>'+
        '<span class="chip" title="SEBI TOPS order-rate: orders in the trailing 1 s window per exchange/segment (limit 10)">TOPS '+fmtN(rd2.topsUsed||0)+'/'+(rd2.topsLimit||10)+'·s</span>'+
        (lh.ok!==undefined? '<span class="chip '+(lh.ok?'ok':'err')+'">last test '+(lh.ok?'ok':esc(String(lh.error||'fail').slice(0,24)))+'</span>':'<span class="chip">not tested yet</span>')+
      '</div>'+
      '<div class="ubar mb8" title="TOPS burst usage (trailing 1 s, limit 10/s)"><span class="'+(topsPct>80?'dn':topsPct>50?'warn':'ok')+'" style="width:'+topsPct+'%"></span></div>'+
      '<div class="kv"><span class="k">Last health</span><span class="v">'+esc((lh.at||'—').slice(0,19).replace('T',' '))+(lh.ok!==undefined? ' · <span class="'+(lh.ok?'up':'dn')+'">'+(lh.ok?'ok':esc(String(lh.error||'').slice(0,60)))+((lh.funds!=null)?' · funds '+fmtC(lh.funds):'')+((lh.positions!=null)?' · '+lh.positions+' positions':'')+'</span>':'')+'</span></div>'+
      '<div class="flex mt8 wrap"><button class="btn sm" data-x="conn-health" data-id="'+b.id+'">'+ic.refresh+' Test connectivity</button><button class="btn sm" data-x="conn-creds" data-id="'+b.id+'" data-broker="'+esc(b.broker)+'">Credentials</button><button class="btn sm pri" data-x="conn-certify" data-id="'+b.id+'" title="Run the live broker certification checklist">'+ic.shield+' Certify Adapter</button>'+(rd2.ipStatus!=='VERIFIED'?'<button class="btn sm" data-x="conn-ip" data-id="'+b.id+'">Mark IP verified</button>':'')+(rd2.tokenMode==='oauth'?'<button class="btn sm pri" data-x="conn-oauth" data-id="'+b.id+'">'+ic.plug+' Authorize (OAuth)</button>':'')+(b.broker!=='PAPER'?'<button class="btn sm dng" data-x="conn-remove" data-id="'+b.id+'" data-broker="'+esc(b.broker)+'" title="Disconnect and delete this connection — encrypted credentials are wiped">'+ic.trash+' Remove</button>':'')+(meta&&meta.docs?'<a class="link xs" style="align-self:center" href="'+esc(meta.docs)+'" target="_blank" rel="noopener">API docs ↗</a>':'')+'</div></div>';}).join('')+'</div>'+
    '<div class="banner amber"><span class="ic">'+ic.warn+'</span><div class="bd"><b>Compliance reality check (§19)</b><div class="sub">Since 2026, order APIs at Zerodha/Dhan/Groww etc. only accept calls from a whitelisted static IP; personal-app IPs may only be shared with immediate family. A multi-user platform needs an empanelled algo-provider partnership or per-user dedicated IPs. Orders also need the exchange algo identifier. Verify every point with the broker and counsel before enabling LIVE mode.</div></div></div>';
  }

  /* ---------- OAuth redirect flow: server issues a one-time state + the authorize URL ---------- */
  async function startOauth(connId, brokerName){
    const r = await api('POST','/brokers/'+connId+'/oauth/start',{}).catch(e=>({status:0, body:{error:e.message}}));
    if(r.status===200 && r.body.ok){
      toast('ok','Broker authorization opened', 'sign in at '+esc(brokerName||r.body.broker)+' — your PIN/password stay at the broker; the daily token returns via the redirect');
      if(r.body.authUrl) window.open(r.body.authUrl, '_blank', 'width=560,height=760');
      return r.body;
    }
    toast('err','OAuth start failed', ((r.body&&r.body.error)||('HTTP '+r.status)).slice(0,160));
    return null;
  }

  /* ---------- Connect / credentials modal — STRICTLY reactive to the broker slug ---------- */
  function credsModal(connId, brokerName){
    const editing = !!connId;
    const bk0 = brokerName || brokerNames()[0];
    const oauthReady = {};   // broker → {callbackUrl} from the server readiness rows
    openModal('<div class="mhead">'+ic.plug+'<h2 id="cm-title"></h2></div><div class="mbody">'+
    (editing? '<div class="xs dim mb8">Existing credentials are replaced on save (they are never readable back — tokens rotate daily anyway).</div>'
      : '<div class="frow"><div><label class="lbl2">Broker</label><select class="sel" id="cmb">'+brokerNames().map(b=>'<option value="'+esc(b)+'"'+(b===bk0?' selected':'')+'>'+esc(b)+'</option>').join('')+'</select></div>'+
        '<div><label class="lbl2">Client ID / User ID</label><input class="inp mono" id="ccid"></div></div>')+
    /* ---- per-broker setup instructions (re-rendered on every broker change) ---- */
    '<div id="cm-setup" class="banner blue mb8"><span class="ic">'+ic.ok+'</span><div class="bd" id="cm-setup-bd"></div></div>'+
    /* ---- v9.2: plain-http deployment warning (Indian brokers require https for live OAuth) ---- */
    '<div id="cm-insecure"></div>'+
    /* ---- redirect / callback URL: prominent, read-only, one-click copy ---- */
    '<div class="field"><label class="lbl2">Redirect / Callback URL — add this to your broker app exactly as shown</label>'+
    '<div class="frow" style="gap:8px"><input class="inp mono" id="cmcb" readonly style="flex:1; background:var(--bg3); color:var(--tx0)">'+
    '<button class="btn sm" id="cm-copy" title="Copy the callback URL" style="white-space:nowrap">'+ (window.CHART_ICONS? '':'⧉ ')+'Copy</button></div>'+
    '<div class="xs dim" id="cm-oauthnote"></div></div>'+
    '<div id="cmfields"></div>'+
    /* direct-token mode (Dhan / INDmoney): collapsible paste section, rebuilt per broker */
    '<div id="cmdirect"></div>'+
    '<div class="banner blue" style="margin-bottom:0"><span>'+ic.ok+'</span><div class="bd"><b>Zero-secret collection — stored encrypted (AES-256-GCM)</b><div class="sub">AlgoHub never asks for your broker login password, PIN/MPIN, TOTP secret, PAN, Aadhaar or bank details. Only app-level API fields are collected; the daily access token arrives via the OAuth redirect (or direct paste for Dhan Direct / INDmoney) and is stored encrypted — it is never displayed or returned by any API.</div></div></div>'+
    '<div id="cmerr"></div></div>'+
    '<div class="mfoot"><span class="xs dim" style="margin-right:auto">docs: <a class="link" id="cmdocs" href="#" target="_blank" rel="noopener"></a></span>'+
    /* the primary action button — label (and existence) driven by sync(), never stale */
    '<button class="btn pri" id="cm-auth"></button>'+
    '<button class="btn" data-x="close-ovl">Cancel</button><button class="btn pri" id="cmgo"></button></div>');
    const current = ()=> editing? bk0 : (($('#cmb')||{value:bk0}).value || bk0);
    const sync = async ()=>{
      await ensureMeta();                       // registry-driven once the engine has answered
      const bk = current();
      const meta = metaOf(bk);
      /* 1. modal title — this exact broker */
      const title = $('#cm-title'); if(title) title.innerHTML = (editing? 'Update credentials — ' : 'Connect a broker — ') + esc(meta.name) + ' <span class="dim xs" style="font-weight:400">· '+esc(meta.label||meta.slug)+'</span>';
      /* 2. setup instructions — this exact broker */
      const setup = $('#cm-setup-bd');
      if(setup) setup.innerHTML = '<b>'+esc(meta.name)+' — '+(meta.authMode==='oauth' ? 'OAuth redirect flow' : 'Direct-token mode')+'</b><div class="sub">'+esc(meta.setupNote || '')+'</div>';
      /* 2b. plain-http deployment warning — inside the modal, per the v9.2 contract */
      const ins = $('#cm-insecure'); if(ins) ins.innerHTML = insecureOriginWarning();
      /* 3. read-only redirect/callback URL — THIS broker's exact callback (live origin) */
      const cb = $('#cmcb'); if(cb) cb.value = redirectUrlFor(bk);
      const note = $('#cm-oauthnote');
      if(note) note.innerHTML = meta.authMode==='oauth'
        ? esc('Configured for ' + meta.name + ': the callback path /api/brokers/callback/' + meta.slug + ' — the daily token is exchanged server-side.')
        : esc('Direct-token mode: no redirect is needed for ' + meta.name + ' — paste the daily access token below.');
      /* 4. minimal allowlisted fields — THIS broker only */
      const fld = $('#cmfields'); if(fld) fld.innerHTML = brokerFieldsHtml(bk);
      /* 5. direct-token note — the accessToken field is already in the allowlisted fields
            above (registry-driven); the note replaces the old duplicate-input section */
      const dir = $('#cmdirect');
      if(dir) dir.innerHTML = meta.authMode==='direct'
        ? '<div class="xs dim" style="margin-bottom:12px"><b>Direct-token mode:</b> the Access Token field above is the only place AlgoHub accepts a pasted token — ' + esc(meta.name) + ' issues it directly from its console; no broker password is involved. Stored encrypted (AES-256-GCM), never displayed.</div>'
        : '';
      /* 6. docs link */
      const a = $('#cmdocs'); if(a){ a.href = meta.docs||'#'; a.textContent = meta.docs||''; }
      /* 7. THE PRIMARY ACTION BUTTON — rebuilt for the selected broker (the bug fix):
            OAuth → "Authorize via <BROKER_NAME>" · direct → "Save Token & Connect" */
      const ab = $('#cm-auth');
      if(ab){
        ab.dataset.broker = bk; ab.dataset.slug = meta.slug; ab.dataset.authMode = meta.authMode;
        if(meta.authMode==='oauth'){ ab.style.display=''; ab.innerHTML = ic.plug + ' Authorize via ' + esc(meta.name); }
        else { ab.style.display='none'; ab.innerHTML = ''; }
      }
      const go = $('#cmgo');
      if(go) go.innerHTML = (meta.authMode==='direct' && !editing) ? 'Save Token & Connect' : (editing?'Save credentials':'Create connection');
      $('#cmerr').innerHTML='';
    };
    const sel = $('#cmb'); if(sel) sel.onchange = ()=>sync();   // STRICT: every broker change re-renders
    $('#cm-copy').onclick = ()=>copyText($('#cmcb').value, 'Redirect / callback URL');
    api('GET','/brokers/readiness',undefined,{toast:false}).then(x=>{ (x.body.rows||[]).forEach(r2=>{ if(r2.callbackUrl) oauthReady[r2.broker]=r2; }); if(x.body.publicUrl) S.publicUrl = x.body.publicUrl; if(x.body.publicUrlSource && state.meta) state.meta.publicUrlSource = x.body.publicUrlSource; }).catch(()=>{});
    sync();
    $('#cmgo').onclick = async ()=>{
      const bk = current();
      const meta = metaOf(bk);
      const secrets={}; const missing=[];
      (meta.fields||[]).forEach(f=>{ const v = ($('#cf-'+f.k)||{value:''}).value.trim(); if(v) secrets[f.k]=v; else if(f.req) missing.push(f.label); });
      const directTok = ($('#cf-accessToken')||{value:''}).value.trim();
      if(meta.authMode==='direct' && directTok) secrets.accessToken = directTok;
      if(missing.length){ $('#cmerr').innerHTML = banner('red','Missing required fields', esc(missing.join(', '))); return; }
      if(!Object.keys(secrets).length){ $('#cmerr').innerHTML = banner('red','Nothing to save','enter at least one app-level credential.'); return; }
      if(editing){ const r = await api('POST','/brokers/'+connId+'/credentials',{secrets});
        if(r.status!==200){ $('#cmerr').innerHTML = banner('red','Rejected', esc((r.body&&r.body.error)||('HTTP '+r.status))); return; }
        toast('ok','Credentials stored','encrypted at rest · run Test to verify'); closeModal(); safeRender(); }
      else {
        /* the slug — never another broker's — travels to the API, which re-validates it */
        const r = await api('POST','/brokers',{broker: meta.slug, label: meta.name+' connection', clientId:$('#ccid').value, secrets});
        if(r.status!==200){ const code=(r.body&&r.body.code)==='INVALID_BROKER'; $('#cmerr').innerHTML = banner('red', code?'Unknown broker':'Rejected', esc((r.body&&r.body.error)||('HTTP '+r.status))); return; }
        toast('ok','Connection created', (meta.authMode==='oauth' ? 'now click "Authorize via '+meta.name+'" to open the broker login'
          : (directTok? 'token stored encrypted — run Test to verify' : 'now paste the daily access token (direct-token mode)')));
        invalidateMeta(); closeModal(); safeRender();
      }
    };
    const ab = $('#cm-auth');
    if(ab) ab.onclick = async ()=>{
      const bk = current();
      const meta = metaOf(bk);
      if(meta.authMode!=='oauth'){ toast('warn','Direct-token mode','this broker has no OAuth redirect — paste the daily access token and use “Save Token & Connect”'); return; }
      // the connection must exist before the flow can start — create silently if needed
      if(!editing){
        const secrets={}; let missing=[];
        (meta.fields||[]).forEach(f=>{ const v = ($('#cf-'+f.k)||{value:''}).value.trim(); if(v) secrets[f.k]=v; else if(f.req) missing.push(f.label); });
        if(missing.length){ $('#cmerr').innerHTML = banner('red','Fill the API fields first', esc(missing.join(', '))+' — the authorize URL embeds your API key.'); return; }
        const r = await api('POST','/brokers',{broker: meta.slug, label: meta.name+' connection', clientId:($('#ccid')||{value:''}).value, secrets, mode:'LIVE'});
        if(r.status!==200){ $('#cmerr').innerHTML = banner('red','Rejected', esc((r.body&&r.body.error)||('HTTP '+r.status))); return; }
        closeModal(); await startOauth(r.body.connector.id, meta.name); safeRender();
      } else {
        await startOauth(connId, meta.name);
      }
    };
  }

  /* ---------- live broker certification modal (v9): five-step checklist ---------- */
  function certifyModal(connId){
    const broker = (S.brokers.find(b=>b.id===connId)||{}).broker || '';
    const run = async (opts)=>{
      const body = $('#cert-body'); if(!body) return;
      body.innerHTML = '<div class="xs dim">running certification…</div>';
      const r = await api('POST','/brokers/'+connId+'/certify', opts).catch(e=>({status:0, body:{error:e.message}}));
      const rep = r.body && r.body.report;
      if(r.status!==200 || !rep){ body.innerHTML = banner('red','Certification could not run', esc((r.body&&r.body.error)||('HTTP '+r.status))); return; }
      body.innerHTML =
        (rep.ok? banner('green','Checklist '+(rep.dryRun?'passed (dry-run, read-only)':'passed'), esc(rep.note||''))
               : banner('red','Checklist FAILED', esc(rep.note||'')))+
        '<table class="t dense"><tbody>'+(rep.steps||[]).map(s=>'<tr><td style="width:70px">'+(s.skipped?'<span class="chip">SKIP</span>':(s.ok?'<span class="chip ok">PASS</span>':'<span class="chip err">FAIL</span>'))+'</td><td class="sm"><b>'+esc(s.name)+'</b><div class="xs dim tx1">'+esc(s.detail||'')+'</div></td></tr>').join('')+'</tbody></table>'+
        '<div class="xs dim mt8">Algo-ID '+esc(rep.algoId||'—')+' · verdict persisted on the connection'+(rep.auditHash? ' · audit hash '+esc(String(rep.auditHash).slice(0,10))+'…':'')+(rep.canary&&rep.canary.orderId? ' · canary order '+esc(rep.canary.orderId):'')+'</div>';
      safeRender();
    };
    /* every connector is LIVE (real-brokers-only) — the API requires password step-up
       for ANY certification of a LIVE connector, dry-run included. The confirm runs
       inline inside the modal body (the generic overlay would replace this modal). */
    const confirmThen = (what, fn)=>{
      const body = $('#cert-body'); if(!body) return;
      body.innerHTML =
        '<div class="field"><label class="lbl2">Confirm your password — '+esc(what)+'</label>'+
        '<input class="inp" id="cert-pass" type="password" autocomplete="off" placeholder="your AlgoHub password" style="margin-top:6px">'+
        '<div class="xs dim mt8">A LIVE connector requires password confirmation before any certification runs (read-only dry-run included — it writes the verdict to the audit chain).</div></div>'+
        '<div class="flex mt8" style="gap:8px"><button class="btn pri" id="cert-go">Confirm & run</button><button class="btn" id="cert-cancel">Cancel</button></div>';
      const go = async ()=>{
        const pass = ($('#cert-pass')||{value:''}).value;
        const r = await api('POST','/auth/stepup',{password:pass}).catch(e=>({body:{error:e.message}}));
        if(!(r.body && r.body.cap)){
          body.innerHTML = banner('red','Not confirmed', esc((r.body&&r.body.error)||'password check failed'))+
            '<div class="mt8"><button class="btn sm" id="cert-retry">Back</button></div>';
          const rb = $('#cert-retry'); if(rb) rb.onclick = ()=>idle();
          return;
        }
        fn(r.body.cap);
      };
      const kp = $('#cert-pass'); if(kp){ kp.onkeydown = e=>{ if(e.key==='Enter') go(); }; kp.focus(); }
      $('#cert-go').onclick = go;
      $('#cert-cancel').onclick = ()=>idle();
    };
    const idle = ()=>{
      const body = $('#cert-body'); if(!body) return;
      body.innerHTML = '<div class="xs dim">Start with the read-only dry-run (password confirmation required), then run the full checklist with the live canary when you are ready.</div>'+
        '<div class="flex mt8" style="gap:8px"><button class="btn pri" id="cert-start">'+ic.refresh+' Run dry-run</button></div>';
      $('#cert-start').onclick = ()=>confirmThen('read-only dry-run certification', cap=>run({dryRun:true, stepUpCap:cap}));
    };
    openModal('<div class="mhead">'+ic.shield+'<h2>Certify adapter — '+esc(broker)+'</h2></div><div class="mbody">'+
      '<div class="xs dim mb8">Five-step checklist: <b>1</b> daily session · <b>2</b> health + funds reads · <b>3</b> positions + instrument-master token · <b>4</b> live canary (place → modify 1 tick → cancel → broker book CANCELLED + flat; only with explicit consent, never in the dry-run) · <b>5</b> SHA-256 audit chain + Algo-ID. A LIVE connector and any canary require password confirmation.</div>'+
      '<div id="cert-body"></div></div>'+
      '<div class="mfoot"><button class="btn" id="cert-dry">'+ic.refresh+' Re-run dry-run</button>'+
      '<button class="btn dng" id="cert-live">'+ic.shield+' Full certification (live canary)</button>'+
      '<button class="btn pri" style="margin-left:auto" data-x="close-ovl">Close</button></div>');
    $('#cert-dry').onclick = ()=>confirmThen('read-only dry-run certification', cap=>run({dryRun:true, stepUpCap:cap}));
    $('#cert-live').onclick = ()=>confirmThen('FULL certification — places the 1-lot canary order at the broker (place → modify → cancel — nothing is held open)', cap=>run({confirmLive:true, dryRun:false, stepUpCap:cap}));
    idle();
  }

  /* public surface consumed by web/app.js (screen router + click handlers) */
  window.BrokersView = {
    ensureMeta, invalidateMeta, metaOf, slugOf, brokerNames, redirectUrlFor, publicBase, insecureOriginWarning,
    screen: scrBrokers, credsModal, certifyModal, startOauth, copyText,
    FALLBACK_META,
  };
})();
