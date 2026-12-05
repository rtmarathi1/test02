#!/usr/bin/env node
/* Playwright UI E2E — the Connect-Broker modal is STRICTLY reactive to the selected broker.
   Verifies the "Authorize via ZERODHA" bug fix for all 7 brokers:
     · selecting a broker re-renders the modal title, setup instructions, the read-only
       redirect/callback URL, the minimal field set and the primary button label
     · OAuth brokers  → "Authorize via <BROKER_NAME>"
     · direct brokers → "Save Token & Connect" (Dhan Direct / INDmoney)
     · the callback URL always carries the SELECTED broker's own slug — never Zerodha's
       URL for another broker
     · the generated OAuth authorize URL per broker matches that broker's domain

   ISOLATION: boots BOTH services against a fresh mkdtemp DATA_DIR on spare ports —
   the production data/ directory is never touched and the temp dir is deleted on exit.
   Run:  node tests/brokers-ui.e2e.mjs   (requires: node >= 22, playwright chromium) */
import fs from 'fs';
import os from 'os';
import path from 'path';
import {spawn} from 'child_process';
import {createRequire} from 'module';

const require = createRequire(import.meta.url);
const {chromium} = require('playwright');

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const PORT = parseInt(process.env.UI_PORT || '3210', 10);
const ENGINE_PORT = parseInt(process.env.UI_ENGINE_PORT || '8113', 10);
const BASE = 'http://127.0.0.1:' + PORT;

const results = [];
function ok(name, pass, detail=''){
  results.push({name, pass});
  console.log((pass ? '  ✓ ' : '  ✗ ') + name + (detail ? '  [' + detail + ']' : ''));
}

const sleep = ms => new Promise(r=>setTimeout(r, ms));
/* serve.py forks a multiprocessing pool whose workers share the LISTENING SOCKET FD —
   SIGKILLing the parent leaves socket-holding workers behind. Sweep any stray engine
   carrying OUR ENGINE_PORT in its environ (the live stack uses 8111, never matched). */
function sweepStrayEngines(port){
  try{
    for(const d of fs.readdirSync('/proc')){
      if(!/^\d+$/.test(d)) continue;
      let cmd = '';
      try{ cmd = fs.readFileSync('/proc/' + d + '/cmdline', 'utf8'); }catch(e){ continue; }
      if(!cmd.includes('engine/serve.py')) continue;
      let env = '';
      try{ env = fs.readFileSync('/proc/' + d + '/environ', 'utf8'); }catch(e){}
      if(env.includes('ENGINE_PORT=' + port)){ try{ process.kill(+d, 'SIGKILL'); }catch(e){} }
    }
  }catch(e){}
}
async function waitHealthy(url, tries=60){
  for(let i=0;i<tries;i++){
    try{ const r = await fetch(url); if(r.ok) return true; }catch(e){}
    await sleep(500);
  }
  return false;
}

async function main(){
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'algohub-ui-e2e-'));
  const procs = [];
  const die = async (code)=>{
    for(const p of procs){ try{ p.kill('SIGTERM'); }catch(e){} }
    await sleep(600);                      // serve.py ignores SIGTERM — escalate
    for(const p of procs){ try{ p.kill('SIGKILL'); }catch(e){} }
    sweepStrayEngines(ENGINE_PORT);        // fork-pool workers survive the parent — sweep them
    try{ fs.rmSync(dataDir, {recursive:true, force:true}); }catch(e){}
    process.exit(code);
  };
  try{
    /* ---- boot the isolated stack (engine healthy FIRST so the server's boot
       health-check never races it and auto-starts an untracked detached engine) ---- */
    procs.push(spawn('python3', ['engine/serve.py'],
      {cwd:ROOT, env:{...process.env, ENGINE_PORT:String(ENGINE_PORT)}, stdio:'ignore'}));
    if(!await waitHealthy('http://127.0.0.1:' + ENGINE_PORT + '/health')){ console.error('engine did not become healthy'); return die(1); }
    procs.push(spawn('node', ['server/index.js'],
      {cwd:ROOT, env:{...process.env, PORT:String(PORT), ENGINE_PORT:String(ENGINE_PORT),
        DATA_DIR:dataDir, ENGINE_URL:'http://127.0.0.1:'+ENGINE_PORT}, stdio:'ignore'}));
    if(!await waitHealthy(BASE + '/api/health')){ console.error('server did not become healthy'); return die(1); }
    console.log('isolated stack up: server :' + PORT + ' · engine :' + ENGINE_PORT + ' · DATA_DIR ' + dataDir);

    /* ---- register + sign in via the API, then hand the token to the UI ---- */
    const email = 'ui_e2e_' + Date.now() + '@test.in';
    await fetch(BASE + '/api/auth/signup', {method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({email, password:'secret12345', name:'UI E2E'})});
    const login = await fetch(BASE + '/api/auth/login', {method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({email, password:'secret12345'})}).then(r=>r.json());
    const token = login.token;

    const browser = await chromium.launch();
    const page = await browser.newPage({viewport:{width:1440, height:900}});
    /* the token must exist BEFORE app.js boots (S.token is read at parse time) */
    await page.addInitScript(t=>localStorage.setItem('ah-token', t), token);
    await page.goto(BASE + '/#/brokers', {waitUntil:'networkidle'});
    await page.waitForSelector('[data-x="connect"]', {timeout: 20000});
    await page.click('[data-x="connect"]');
    await page.waitForSelector('#cmb', {timeout: 8000});
    ok('Connect Broker modal opens', true);

    /* ---- the 7-broker reactivity matrix ---- */
    const BROKERS = [
      {key:'ZERODHA',   name:'Zerodha',  slug:'zerodha',  authMode:'oauth',  host:'kite.zerodha.com'},
      {key:'UPSTOX',    name:'Upstox',   slug:'upstox',   authMode:'oauth',  host:'api.upstox.com'},
      {key:'FYERS',     name:'Fyers',    slug:'fyers',    authMode:'oauth',  host:'api-t1.fyers.in'},
      {key:'DHAN',      name:'Dhan',     slug:'dhan',     authMode:'direct', host:null},
      {key:'ANGEL ONE', name:'Angel One',slug:'angelone', authMode:'oauth',  host:'smartapi.angelone.in'},
      {key:'GROWW',     name:'Groww',    slug:'groww',    authMode:'oauth',  host:'api.groww.in'},
      {key:'INDMONEY',  name:'INDmoney', slug:'indmoney', authMode:'direct', host:null},
    ];
    const fieldCounts = {};
    for(const b of BROKERS){
      await page.selectOption('#cmb', b.key);
      await page.waitForFunction((name)=>{ const t = document.querySelector('#cm-title'); return t && t.textContent.includes(name); }, b.name, {timeout:5000})
        .catch(()=>{});
      /* the whole modal re-render (title → setup → callback → fields → direct section) must settle */
      await page.waitForFunction((mode)=>{ const d = document.querySelector('#cmdirect'); const f = document.querySelector('#cmfields');
        return mode==='direct' ? !!(d && d.textContent.includes('Direct-token mode')) : !!(d && d.children.length===0 && f && f.children.length>0); },
        b.authMode, {timeout:5000}).catch(()=>{});
      const title = await page.textContent('#cm-title');
      ok(b.slug + ': title re-renders to the selected broker', title.includes(b.name), title.trim().slice(0,60));

      const btn = page.locator('#cm-auth');
      const visible = await btn.isVisible();
      const btnText = visible ? (await btn.textContent()).trim() : '';
      const dataset = await btn.evaluate(el=>({broker:el.dataset.broker, slug:el.dataset.slug, mode:el.dataset.authMode}));
      if(b.authMode==='oauth'){
        ok(b.slug + ': button reads "Authorize via ' + b.name + '" (never a stale broker)',
           visible && btnText.replace(/\s+/g,' ').includes('Authorize via ' + b.name) && dataset.broker===b.key,
           btnText.slice(0,44) + ' · data-slug ' + dataset.slug);
      } else {
        ok(b.slug + ': direct-token mode hides the OAuth button', !visible, dataset.mode);
        const go = (await page.textContent('#cmgo')).trim();
        ok(b.slug + ': primary action reads "Save Token & Connect"', go==='Save Token & Connect', go);
      }

      const cb = await page.inputValue('#cmcb');
      const otherSlugs = BROKERS.filter(x=>x.slug!==b.slug).map(x=>x.slug);
      ok(b.slug + ': callback URL carries THIS broker\'s slug only',
         cb.includes('/api/brokers/callback/' + b.slug) && !otherSlugs.some(s=>cb.includes('/callback/'+s)),
         cb.replace(/^https?:\/\//,'').slice(0,70));

      const setup = await page.textContent('#cm-setup-bd');
      ok(b.slug + ': setup instructions re-render', setup.includes(b.name) && setup.length > 40, setup.slice(0,50) + '…');

      const fields = await page.locator('#cmfields .field').count();
      fieldCounts[b.slug] = fields;
      if(b.slug==='zerodha'){
        const labels = await page.locator('#cmfields label').allTextContents();
        ok(b.slug + ': only the minimal allowlisted fields (apiKey/apiSecret/accessToken)',
           fields===3 && labels.some(l=>l.includes('API Key')), fields + ' fields');
      }
      if(b.slug==='dhan'){
        ok(b.slug + ': direct-token accessToken field present (single ID, no duplicate section)',
           await page.locator('#cmfields input#cf-accessToken').count()===1, 'accessToken field');
      }
    }
    const fc = JSON.stringify(fieldCounts);
    ok('field sets differ per broker (strict allowlists, no copy-paste modal)', fieldCounts.zerodha===3 && fieldCounts.dhan===2 && fieldCounts.groww===4, fc);

    /* ---- OAuth authorize URL per broker through the real API (server-side check;
           no real broker page is loaded in the browser) ---- */
    for(const b of BROKERS){
      const cr = await fetch(BASE + '/api/brokers', {method:'POST', headers:{Authorization:'Bearer ' + token, 'Content-Type':'application/json'},
        body: JSON.stringify({broker: b.slug, label: b.slug + ' ui-e2e', secrets: b.authMode==='oauth' ? {apiKey:'ui_e2e_'+b.slug} : {clientId:'ui_e2e_'+b.slug}})}).then(r=>r.json());
      const conn = cr.connector;
      if(!conn){ ok(b.slug + ': connector created via the API (slug accepted)', false, JSON.stringify(cr).slice(0,80)); continue; }
      ok(b.slug + ': connector created via the API (slug accepted)', conn.broker === b.key, conn.id);
      if(!b.host) continue;
      const st = await fetch(BASE + '/api/brokers/' + conn.id + '/oauth/start',
        {method:'POST', headers:{Authorization:'Bearer ' + token, 'Content-Type':'application/json'}, body:'{}'}).then(r=>r.json());
      const url = String(st.authUrl||'');
      ok(b.slug + ': OAuth authorize URL belongs to ' + b.host + ' (never Zerodha\'s for another broker)',
         url.includes(b.host) && (b.slug==='zerodha' || !url.includes('kite.zerodha.com')),
         url.slice(0, 60));
      ok(b.slug + ': OAuth callback is this broker\'s own slug', String(st.callbackUrl||'').includes('/api/brokers/callback/' + b.slug), '');
    }
    /* ---- OAuth callback HTML pages (the browser-visible end of the redirect flow).
           Regression: these pages used to answer 500 "esc is not defined" — every broker
           redirect from a real OAuth sign-in would have landed on an error page. ---- */
    {
      const unk = await fetch(BASE + '/api/brokers/callback/notabroker', {headers:{Accept:'text/html,application/xhtml+xml'}});
      const unkText = await unk.text();
      ok('callback: unknown slug renders a friendly HTML page (HTTP 200, never 500)',
         unk.status===200 && unkText.includes('Broker connection') && unkText.includes('zerodha, upstox, fyers, dhan, angelone, groww, indmoney'),
         'HTTP ' + unk.status);
      const nost = await fetch(BASE + '/api/brokers/callback/upstox?code=x', {headers:{Accept:'text/html,application/xhtml+xml'}});
      ok('callback: missing/expired state renders the retry page (HTTP 200)',
         nost.status===200 && (await nost.text()).includes('invalid or expired OAuth state'), 'HTTP ' + nost.status);
      const xss = await fetch(BASE + '/api/brokers/callback/%3Cscript%3Ealert(1)%3C%2Fscript%3E', {headers:{Accept:'text/html,application/xhtml+xml'}});
      const xssText = await xss.text();
      ok('callback: hostile slug text is HTML-escaped (no injected markup)',
         xss.status===200 && !xssText.includes('<script>alert(1)</script>') && xssText.includes('&lt;script&gt;'), 'HTTP ' + xss.status);
    }

    await page.screenshot({path:'/tmp/render/brokers-modal-reactive.png'}).catch(()=>{});
    await browser.close();

    const failed = results.filter(r=>!r.pass);
    console.log('\\n' + (failed.length ? 'FAILED ' + failed.length : 'ALL PASS') + ' — ' + results.length + ' UI checks');
    return die(failed.length ? 1 : 0);
  }catch(e){
    console.error('UI E2E crashed:', e.message);
    return die(1);
  }
}
main();
