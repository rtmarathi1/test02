#!/usr/bin/env node
/* deploy-start — defensive foreground supervisor for hosted/preview deployments.
   APP root is the repo root (the directory containing scripts/), where server/,
   engine/ and web/ live after the restructure — `npm start` from the repo root.
   Robustness contract for unknown runtimes:
   · python3 missing        → log clearly, start the Node server alone (degraded mode;
                               engine-dependent features degrade, UI/API stay up)
   · engine process dies    → logged, NOT fatal — the server keeps serving
   · server process dies    → fatal, exit 1 so the platform restarts us
   · app data dir unwritable→ DATA_DIR falls back to /tmp/algohub-data (logged)
   · PORT env respected by server/index.js (default 3000); ENGINE_PORT default 8111   */
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const APP = path.dirname(path.dirname(fileURLToPath(import.meta.url)));   // …/download/algohub

/* load APP/.env (zero-dependency parser) — real environment variables always win.
   Without this, `npm start` never saw ALGOHUB_SECRET/PORT/CORS settings and the
   encrypted broker-credential store silently ran on the dev default key. */
function loadDotEnv(p){
  try{
    for(const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)){
      if(/^\s*#/.test(line)) continue;
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if(!m) continue;
      let v = m[2].trim();
      if((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if(process.env[m[1]] === undefined){ process.env[m[1]] = v; }
    }
  }catch(e){ /* no .env — fine */ }
}
try{ loadDotEnv(path.join(APP, '.env')); }catch(e){}

const ENGINE_PORT = process.env.ENGINE_PORT || '8111';
const children = [];
let shuttingDown = false;

function shutdown(code = 0){
  if(shuttingDown) return;
  shuttingDown = true;
  for(const {c} of children){ try{ c.kill('SIGTERM'); }catch{} }
  setTimeout(()=>{ for(const {c} of children){ try{ c.kill('SIGKILL'); }catch{} } process.exit(code); }, 3000);
}
process.on('SIGTERM', ()=>shutdown(0));
process.on('SIGINT',  ()=>shutdown(0));

function launch(name, cmd, args, extraEnv = {}, fatal = false){
  const c = spawn(cmd, args, {cwd: APP, env: {...process.env, ...extraEnv}, stdio: ['ignore', 'inherit', 'inherit']});
  c.on('error', (e)=>{
    if(shuttingDown) return;
    console.error(`[deploy-start] ${name} failed to launch (${e.message})${fatal ? ' — fatal' : ' — continuing without it'}`);
    if(fatal) shutdown(1);
  });
  c.on('exit', (code, sig)=>{
    if(shuttingDown) return;
    console.error(`[deploy-start] ${name} exited (code=${code} sig=${sig})${fatal ? ' — fatal' : ' — continuing without it'}`);
    if(fatal) shutdown(code === 0 ? 0 : 1);
  });
  children.push({name, c});
}

/* runtime diagnostics visible in deploy logs */
const nv = process.versions.node;
const [maj, min] = nv.split('.').map(Number);
if(maj < 22 || (maj === 22 && min < 5)){
  console.error(`[deploy-start] WARNING: Node ${nv} — server requires node:sqlite (Node >= 22.5). It will crash; upgrade the runtime.`);
}else{
  console.log(`[deploy-start] Node ${nv} OK`);
}

/* writable data dir — read-only container filesystems get a /tmp fallback */
const dataDir = path.join(APP, 'data');
const effectiveDataDir = process.env.DATA_DIR || (()=>{
  try{ fs.mkdirSync(dataDir, {recursive: true}); fs.accessSync(dataDir, fs.constants.W_OK); return dataDir; }
  catch{ const tmp = '/tmp/algohub-data'; fs.mkdirSync(tmp, {recursive: true}); return tmp; }
})();

/* python3 present? engine is optional at deploy time (stdlib-only when present) */
let hasPython = false;
try{
  const p = spawn('python3', ['--version'], {stdio: 'ignore'});
  hasPython = await new Promise(r=>{ p.on('exit', c=>r(c === 0)); p.on('error', ()=>r(false)); });
}catch{ hasPython = false; }

if(hasPython){
  console.log(`[deploy-start] starting python engine :${ENGINE_PORT} + node server :${process.env.PORT || 3000}`);
  launch('engine', 'python3', ['engine/serve.py'], {ENGINE_PORT});                 // non-fatal
}else{
  console.error('[deploy-start] python3 NOT available — starting server-only (degraded: no backtests/broker gateway)');
}
launch('server', 'node', ['server/index.js'],
  {DATA_DIR: effectiveDataDir, ...(process.env.ENGINE_URL ? {} : {ENGINE_URL: `http://127.0.0.1:${ENGINE_PORT}`})},
  true);                                                                            // fatal
console.log(`[deploy-start] DATA_DIR=${effectiveDataDir}`);
