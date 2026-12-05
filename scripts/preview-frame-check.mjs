/* preview-frame-check — simulates the platform public preview: a cross-origin parent
   page (:3101) that embeds the app (:3000) in an iframe. Verifies the login page
   actually renders inside the frame (previously X-Frame-Options DENY blocked it). */
import http from 'node:http';
import {chromium} from 'playwright';

const PARENT_HTML = `<!doctype html><html><body>
<iframe id="app" src="http://localhost:3000/" style="width:1200px;height:800px"></iframe>
</body></html>`;

const parent = http.createServer((req,res)=>{ res.setHeader('Content-Type','text/html'); res.end(PARENT_HTML); });
await new Promise(r=>parent.listen(3101, r));

const browser = await chromium.launch();
const page = await browser.newPage();
const errors = [];
page.on('pageerror', e=>errors.push('pageerror: '+e.message));
page.on('console', m=>{ if(m.type()==='error') errors.push('console: '+m.text()); });

await page.goto('http://localhost:3101/', {waitUntil:'networkidle'});
await page.waitForTimeout(1500);

const frame = page.frames().find(f=>f.url().startsWith('http://localhost:3000'));
if(!frame){ console.log('FAIL: iframe for :3000 not found in frame tree'); process.exit(1); }

const rootChildren = await frame.evaluate(()=>document.getElementById('root')?.children.length || 0);
const bodyText = (await frame.evaluate(()=>document.body.innerText)).slice(0, 120).replace(/\n+/g,' | ');
const visible = rootChildren > 0;

console.log('iframe url      :', frame.url());
console.log('#root children  :', rootChildren);
console.log('frame body text :', bodyText);
console.log('page errors     :', errors.length ? errors.join(' ;; ') : 'none');
console.log(visible && errors.length===0 ? 'PASS: app renders inside cross-origin preview iframe' : 'FAIL');
await browser.close(); parent.close();
process.exit(visible && errors.length===0 ? 0 : 1);
