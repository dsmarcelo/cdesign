import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { exportWebsite, websitePages, previewWebsite } from '../src/export';
import { configurePublisher, publishWebsite, deploymentURL, shareFlow, updateShare, listShares, deleteShare } from '../src/publish';

const dirs: string[]=[];
const fixture=()=>{const root=mkdtempSync(join(tmpdir(),'cdesign-export-'));dirs.push(root);const put=(file:string,body:string)=>{mkdirSync(dirname(join(root,file)),{recursive:true});writeFileSync(join(root,file),body);};put('design/cdesign.json',JSON.stringify({version:1,mode:'react',tailwind:false}));return {root,put};};
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});

test('React export preserves stateful code, maps dynamic navigation and bundles dependencies without viewer instrumentation',async()=>{
 const {root,put}=fixture();
 put('design/features/nav.ts',`export const here=()=>location.pathname.replace(/^\\/p\\//,'');export const go=(file:string)=>{location.href=\`/p/\${file}\`};`);
 put('design/components/Counter.tsx',`import {useState} from 'react';export default function Counter(){const [n,set]=useState(0);return <button onClick={()=>set(n+1)}>Count {n}</button>}`);
 put('design/pages/Home.tsx',`import Counter from '../components/Counter';import {go,here} from '../features/nav';export default function Home(){return <main><Counter/><button onClick={()=>go('design/pages/Other.tsx')}>Other</button><p>{here()}</p></main>}`);
 put('design/pages/Other.tsx',`export default function Other(){return <h1>Other</h1>}`);
 put('design/prototype/Secret.tsx',`export default ()=> <div>Secret</div>`);
 expect(websitePages(root)).toEqual(['design/pages/Home.tsx','design/pages/Other.tsx']);
 const {directory,manifest}=await exportWebsite(root,{name:'example',start:'design/pages/Home.tsx'});
 expect(manifest.routes['design/pages/Other.tsx']).toBe('/example/Other/');
 const html=readFileSync(join(directory,'example/index.html'),'utf8');
 expect(html).not.toContain('overlay.js');expect(html).not.toContain('data-cd-file');expect(html).toContain('window.__cdesign');
 const {projectFiles}=await import('../src/project');
 const js=projectFiles(directory).filter(f=>f.endsWith('.js')).map(f=>readFileSync(join(directory,f),'utf8')).join('');
 expect(js).toContain('__cdesign.navigate');expect(js).not.toContain('data-cd-uses');expect(js).not.toContain('Secret');
 const server=previewWebsite(directory);
 try{const base=`http://127.0.0.1:${server.port}`;expect((await fetch(base+'/example/Other/')).status).toBe(200);expect((await fetch(base+'/example/missing/')).status).toBe(404);expect((await fetch(base+'/website.json')).status).toBe(404);}finally{server.stop(true);}
});

test('HTML export expands components, rewrites pages and includes referenced CSS, fonts and images',async()=>{
 const {root,put}=fixture();
 put('design/cdesign.json',JSON.stringify({version:1,mode:'html',tailwind:false}));
 put('design/_head.html','<link rel="stylesheet" href="styles.css">');
 put('design/styles.css','body{background:url("./assets/bg.svg")}');put('design/assets/bg.svg','<svg/>');
 put('design/components/card.html','<section><slot></slot></section>');
 put('design/assets/helper.js',"export const value='included module';");put('design/assets/main.js',"import {value} from './helper.js'; window.example=value;");
 put('design/pages/home.html','<script type="module" src="/design/assets/main.js"></script><c-card><a href="./other.html">Other</a><img src="/design/assets/bg.svg"></c-card>');put('design/pages/other.html','<h1>Other</h1>');
 const result=await exportWebsite(root,{name:'html',start:'design/pages/home.html'});
 const html=readFileSync(join(result.directory,'html/index.html'),'utf8');
 expect(html).toContain('<section>');expect(html).toContain('href="/html/other/"');expect(html).not.toContain('data-cd-');expect(html).not.toContain('<c-card');
 const cssPath=html.match(/href="(\/html\/assets\/[^\"]+\.css)"/)![1];
 expect(readFileSync(join(result.directory,cssPath),'utf8')).toContain('/html/assets/');
});

test('failed export retains previous output; excluded imports, missing links, duplicate routes and source overwrites fail',async()=>{
 const {root,put}=fixture();put('design/pages/home.tsx','export default ()=> <h1>Good</h1>');
 const options={name:'safe',start:'design/pages/home.tsx'};
 const first=await exportWebsite(root,options);const original=readFileSync(join(first.directory,'safe/index.html'),'utf8');
 put('design/prototype/secret.ts','export default "secret"');put('design/pages/home.tsx','import secret from "../prototype/secret";export default ()=> <p>{secret}</p>');
 await expect(exportWebsite(root,options)).rejects.toThrow('Excluded export dependency');
 expect(readFileSync(join(first.directory,'safe/index.html'),'utf8')).toBe(original);
 await expect(exportWebsite(root,options,join(root,'design'))).rejects.toThrow('Output must');
 put('design/pages/home.tsx','export default ()=> <h1>Good</h1>');put('design/pages/home.html','<h1>Collision</h1>');
 await expect(exportWebsite(root,options)).rejects.toThrow('Duplicate website route');
});

test('publisher preserves other websites, rejects collisions and keeps the previous snapshot on deployment failure',async()=>{
 const a=fixture(),b=fixture(),publisher=fixture();
 const oldHome=process.env.CDESIGN_HOME;process.env.CDESIGN_HOME=join(publisher.root,'home');
 try{
 publisher.put('.vercel/project.json',JSON.stringify({projectId:'prj_test',orgId:'team_test'}));configurePublisher(publisher.root,'https://example.vercel.app');
 a.put('design/pages/home.tsx','export default ()=> <h1>A</h1>');b.put('design/pages/home.tsx','export default ()=> <h1>B</h1>');
 const calls:string[][]=[];
 const run=async(args:string[],cwd:string)=>{calls.push(args);if(args[0]==='deploy')expect(existsSync(join(cwd,'.vercel/output/config.json'))).toBe(true);return args[0]==='deploy'?JSON.stringify({status:'ok',deployment:{url:'https://example-123.vercel.app',readyState:'READY'}}):'';};
 await publishWebsite(a.root,{name:'alpha',start:'design/pages/home.tsx'},run);
 await publishWebsite(b.root,{name:'beta',start:'design/pages/home.tsx'},async(args,cwd)=>{if(args[0]==='deploy')expect(existsSync(join(cwd,'.vercel/output/static/alpha/index.html'))).toBe(true);return run(args,cwd);});
 expect(calls.some(a=>a.includes('--prebuilt')&&a.includes('--prod'))).toBe(true);
 const records=readFileSync(join(publisher.root,'sites.json'),'utf8');
 await expect(publishWebsite(a.root,{name:'alpha',start:'design/pages/home.tsx'},async()=>{throw Error('Offline');})).rejects.toThrow('Offline');
 expect(readFileSync(join(publisher.root,'sites.json'),'utf8')).toBe(records);
 await expect(publishWebsite(b.root,{name:'alpha',start:'design/pages/home.tsx'},run)).rejects.toThrow('another local project');
 expect(existsSync(join(publisher.root,'publish.lock'))).toBe(false);
 }finally{if(oldHome===undefined)delete process.env.CDESIGN_HOME;else process.env.CDESIGN_HOME=oldHome;}
});


test('deployment URL parser handles noninteractive JSON, plain JSON and legacy stdout without accepting failed results',()=>{
 const url='https://example-123.vercel.app';
 expect(deploymentURL(JSON.stringify({status:'ok',deployment:{url,readyState:'READY'},message:'Ready'}))).toBe(url);
 expect(deploymentURL(JSON.stringify({url,readyState:'READY'}))).toBe(url);
 expect(deploymentURL(url+'\n')).toBe(url);
 expect(deploymentURL(JSON.stringify({status:'ok',deployment:{url:'example-123.vercel.app',readyState:'READY'}}))).toBe(url);
 expect(()=>deploymentURL(JSON.stringify({status:'error',message:'Upload failed',deployment:{url}}))).toThrow('Upload failed');
 expect(()=>deploymentURL(JSON.stringify({url,readyState:'ERROR'}))).toThrow('ERROR');
 expect(()=>deploymentURL(JSON.stringify({status:'ok',message:url}))).toThrow('no recognized deployment URL');
 expect(()=>deploymentURL(JSON.stringify({url:'https://vercel.app.attacker.example/'}))).toThrow('no recognized deployment URL');
});

test('shared flows publish only the flow pages, neutralize other page links and are deletable without touching other sites',async()=>{
 const a=fixture(),b=fixture(),publisher=fixture();
 const oldHome=process.env.CDESIGN_HOME;process.env.CDESIGN_HOME=join(publisher.root,'home');
 try{
 publisher.put('.vercel/project.json',JSON.stringify({projectId:'prj_test',orgId:'team_test'}));configurePublisher(publisher.root,'https://example.vercel.app');
 a.put('design/pages/Home.tsx',`export default ()=> <main><a href="./Other.tsx">Other</a><a href="./Secret.tsx">Secret</a><a href="https://example.org">Out</a><button onClick={()=>{location.href='/p/design/pages/Secret.tsx'}}>Go</button></main>`);
 a.put('design/pages/Other.tsx','export default ()=> <h1>Other</h1>');
 a.put('design/pages/Secret.tsx','export default ()=> <h1>Secret page</h1>');
 a.put('design/pages/page.html','<a href="./Home.tsx">Home</a><a href="./Secret.tsx">Secret</a><h1>Plain</h1>');
 a.put('design/prototype/x.tsx','export default ()=> <h1>Proto</h1>');
 const frame=(page:string,x:number)=>({page,x,y:0,w:402,h:874});
 a.put('design/flows/checkout.json',JSON.stringify({title:'Checkout',frames:[{...frame('design/pages/Home.tsx',0),states:{'':'Default',empty:'Empty cart'}},frame('design/pages/Other.tsx#sheet',500),{...frame('design/pages/Home.tsx#menu',1000),states:{menu:'Open menu',empty:'Duplicate label'}},frame('design/pages/page.html',1500)]}));
 a.put('design/flows/proto.json',JSON.stringify({title:'Proto',frames:[frame('design/prototype/x.tsx',0)]}));
 a.put('design/flows/empty.json',JSON.stringify({title:'Empty',frames:[]}));
 a.put('design/flows/broken.json','{');
 b.put('design/pages/home.tsx','export default ()=> <h1>B</h1>');
 const config=readFileSync(join(a.root,'design/cdesign.json'),'utf8');
 const run=async(args:string[],_cwd:string)=>args[0]==='deploy'?JSON.stringify({status:'ok',deployment:{url:'https://example-123.vercel.app',readyState:'READY'}}):'';
 await publishWebsite(b.root,{name:'beta',start:'design/pages/home.tsx'},run);
 const first=await shareFlow(a.root,'checkout',run), second=await shareFlow(a.root,'checkout',run);
 expect(first.name).toMatch(/^s-[0-9a-f]{16}$/);expect(first.name).not.toBe(second.name);expect(first.url).toBe(`https://example.vercel.app/${first.name}/`);
 expect(first).toMatchObject({flowId:'checkout',flowTitle:'Checkout',start:'design/pages/Home.tsx',pages:['design/pages/Home.tsx','design/pages/Other.tsx','design/pages/page.html']});
 expect(readFileSync(join(a.root,'design/cdesign.json'),'utf8')).toBe(config);
 const site=join(publisher.root,'sites',first.name);
 const html=readFileSync(join(site,'index.html'),'utf8');
 expect(html).toContain('Empty cart');expect(html).toContain('Open menu');expect(html).not.toContain('Duplicate label');expect(readFileSync(join(site,'Other/index.html'),'utf8')).not.toContain('Empty cart');
 expect(html).toContain('noindex');expect(html).toContain('unlisted=true');expect(readFileSync(join(site,'Home/index.html'),'utf8')).toBe(html);
 expect(existsSync(join(site,'Other/index.html'))).toBe(true);expect(existsSync(join(site,'page/index.html'))).toBe(true);expect(existsSync(join(site,'Secret'))).toBe(false);
 const {projectFiles}=await import('../src/project');
 const out=projectFiles(site).map(f=>readFileSync(join(site,f),'utf8')).join('');
 expect(out).toContain(`/${first.name}/Other/`);expect(out).not.toContain('Secret page');
 const plain=readFileSync(join(site,'page/index.html'),'utf8');
 expect(plain).toContain(`href="/${first.name}/Home/"`);expect(plain).toContain('href="#"');
 expect(out).toContain('"#"');
 // The runtime treats navigation to a page outside the flow as a no-op instead of throwing.
 const script=html.match(/<script>([\s\S]*?)<\/script>/)![1], assigned:string[]=[], store={getItem:()=>null,setItem(){},removeItem(){}};
 const win:any={open:()=>'opened'},listeners:Record<string,(e:any)=>void>={};const loc={href:`https://example.vercel.app/${first.name}/`,origin:'https://example.vercel.app',assign:(u:string)=>assigned.push(u),replace:(u:string)=>assigned.push(u)};
 new Function('window','location','sessionStorage','localStorage','Storage','document',script)(win,loc,store,store,{prototype:store},{addEventListener:(type:string,fn:(e:any)=>void)=>{listeners[type]=fn;}});
 for(const value of ['/p/design/pages/Secret.tsx','https://example.org/','//example.org/x',`/${first.name}/assets/file.pdf`,'/beta/'])win.__cdesign.navigate(value);
 expect(assigned).toEqual([]);
 win.__cdesign.navigate('/p/design/pages/Other.tsx');
 expect(assigned.splice(0)).toEqual([`/${first.name}/Other/`]);
 expect(win.open('https://example.org')).toBe(null);
 let prevented=0;const preventDefault=()=>{prevented++;};
 listeners.submit!({preventDefault});expect(prevented).toBe(1);
 // [href, blocked]: target, download and modifiers never matter, so the stub link carries only its href.
 const press=(raw:string,type='click',extra={})=>{prevented=0;const link={getAttribute:()=>raw,href:new URL(raw,loc.href).href};listeners[type]!({type,button:type==='auxclick'?1:0,preventDefault,target:{closest:(q:string)=>{expect(q).toBe('a[href],area[href]');return link;}},...extra});return prevented===1;};
 for(const raw of ['https://example.org/','mailto:a@example.org','javascript:void(0)','/beta/',`/${first.name}/assets/file.pdf`,'/p/design/pages/Secret.tsx']){
  expect(press(raw)).toBe(true);expect(press(raw,'click',{ctrlKey:true})).toBe(true);expect(press(raw,'auxclick')).toBe(true);
 }
 expect(press('#top')).toBe(false);expect(press(`/${first.name}/Other/`)).toBe(false);expect(press(`/${first.name}/Other/`,'auxclick')).toBe(false);
 expect(assigned).toEqual([]);
 expect(press('/p/design/pages/Other.tsx')).toBe(true);expect(assigned).toEqual([`/${first.name}/Other/`]);
 await expect(shareFlow(a.root,'proto',run)).rejects.toThrow('no pages from design/pages');
 await expect(shareFlow(a.root,'empty',run)).rejects.toThrow('no pages from design/pages');
 await expect(shareFlow(a.root,'missing',run)).rejects.toThrow('Flow not found');
 await expect(shareFlow(a.root,'../flows/checkout',run)).rejects.toThrow('Flow not found');
 await expect(shareFlow(a.root,'broken',run)).rejects.toThrow('not valid');
 // A legacy single-screen record still lists and deletes.
 const records=JSON.parse(readFileSync(join(publisher.root,'sites.json'),'utf8'));
 records['s-legacy']={root:a.root,url:'https://example.vercel.app/s-legacy/',publishedAt:'2020-01-01T00:00:00.000Z',deployment:'https://example-1.vercel.app',share:{page:'design/pages/Home.tsx'}};
 writeFileSync(join(publisher.root,'sites.json'),JSON.stringify(records));mkdirSync(join(publisher.root,'sites/s-legacy'),{recursive:true});writeFileSync(join(publisher.root,'sites/s-legacy/index.html'),'legacy');
 expect(listShares(a.root).length).toBe(3);expect(listShares(a.root).at(-1)).toMatchObject({name:'s-legacy',page:'design/pages/Home.tsx'});expect(listShares(b.root)).toEqual([]);
 await expect(deleteShare(b.root,first.name,run)).rejects.toThrow('not found');
 await expect(deleteShare(a.root,'beta',run)).rejects.toThrow('not found');
 await expect(deleteShare(a.root,first.name,async()=>{throw Error('Offline');})).rejects.toThrow('Offline');
 expect(listShares(a.root).length).toBe(3);
 let staticDir='';
 await deleteShare(a.root,first.name,async(args,cwd)=>{if(args[0]==='deploy'){staticDir=join(cwd,'.vercel/output/static');expect(existsSync(join(staticDir,first.name))).toBe(false);expect(existsSync(join(staticDir,second.name,'index.html'))).toBe(true);expect(existsSync(join(staticDir,'beta/index.html'))).toBe(true);expect(readFileSync(join(staticDir,'robots.txt'),'utf8')).toContain('Disallow: /');}return run(args,cwd);});
 expect(staticDir).not.toBe('');expect(listShares(a.root).map(s=>s.name)).not.toContain(first.name);expect(existsSync(site)).toBe(false);
 await deleteShare(a.root,'s-legacy',run);
 expect(listShares(a.root).map(s=>s.name)).toEqual([second.name]);expect(existsSync(join(publisher.root,'sites/s-legacy'))).toBe(false);
 }finally{if(oldHome===undefined)delete process.env.CDESIGN_HOME;else process.env.CDESIGN_HOME=oldHome;}
});

test('updating a shared flow republishes its latest pages at the same link and keeps the old version on failure',async()=>{
 const a=fixture(),b=fixture(),publisher=fixture();
 const oldHome=process.env.CDESIGN_HOME;process.env.CDESIGN_HOME=join(publisher.root,'home');
 try{
 publisher.put('.vercel/project.json',JSON.stringify({projectId:'prj_test',orgId:'team_test'}));configurePublisher(publisher.root,'https://example.vercel.app');
 for(const n of ['Home','Old','New'])a.put(`design/pages/${n}.tsx`,`export default ()=> <h1>${n} first</h1>`);
 b.put('design/pages/home.tsx','export default ()=> <h1>B</h1>');
 const flow=(title:string,...pages:string[])=>a.put('design/flows/checkout.json',JSON.stringify({title,frames:pages.map((page,i)=>({page,x:i*500,y:0,w:402,h:874}))}));
 const run=async(args:string[],_cwd:string)=>args[0]==='deploy'?JSON.stringify({status:'ok',deployment:{url:'https://example-123.vercel.app',readyState:'READY'}}):'';
 await publishWebsite(b.root,{name:'beta',start:'design/pages/home.tsx'},run);
 flow('Checkout','design/pages/Home.tsx','design/pages/Old.tsx');
 const first=await shareFlow(a.root,'checkout',run);
 const site=join(publisher.root,'sites',first.name);
 const {projectFiles}=await import('../src/project');
 const output=()=>projectFiles(site).sort().map(f=>readFileSync(join(site,f),'utf8')).join('');
 const records=()=>readFileSync(join(publisher.root,'sites.json'),'utf8');
 const config=readFileSync(join(a.root,'design/cdesign.json'),'utf8');

 a.put('design/pages/Home.tsx','export default ()=> <h1>Home second</h1>');
 flow('Checkout v2','design/pages/New.tsx','design/pages/Home.tsx');
 await Bun.sleep(5);
 let deployed=false;
 const updated=await updateShare(a.root,first.name,async(args,cwd)=>{if(args[0]==='deploy'){deployed=true;expect(existsSync(join(cwd,'.vercel/output/static/beta/index.html'))).toBe(true);expect(existsSync(join(cwd,'.vercel/output/static',first.name,'Old'))).toBe(false);}return run(args,cwd);});
 expect(deployed).toBe(true);
 expect(updated).toMatchObject({name:first.name,url:first.url,flowTitle:'Checkout v2',start:'design/pages/New.tsx',pages:['design/pages/New.tsx','design/pages/Home.tsx']});
 expect(updated.publishedAt>first.publishedAt).toBe(true);
 expect(listShares(a.root)).toEqual([updated]);
 expect(output()).toContain('Home second');expect(output()).toContain('New first');expect(output()).not.toContain('Old first');
 expect(existsSync(join(site,'Old'))).toBe(false);
 expect(readFileSync(join(a.root,'design/cdesign.json'),'utf8')).toBe(config);

 const live=output(),saved=records();
 const unchanged=()=>{expect(output()).toBe(live);expect(records()).toBe(saved);expect(existsSync(join(publisher.root,'publish.lock'))).toBe(false);};
 a.put('design/pages/Home.tsx','export default ()=> <h1>Home third</h1>');
 await expect(updateShare(a.root,first.name,async()=>{throw Error('Offline');})).rejects.toThrow('Offline');unchanged();
 await expect(updateShare(b.root,first.name,run)).rejects.toThrow('not found');
 await expect(updateShare(a.root,'beta',run)).rejects.toThrow('not found');
 await expect(updateShare(b.root,'beta',run)).rejects.toThrow('not found');
 await expect(updateShare(a.root,'s-missing',run)).rejects.toThrow('not found');
 await expect(updateShare(a.root,'../x',run)).rejects.toThrow('Website name');
 flow('Empty');
 await expect(updateShare(a.root,first.name,run)).rejects.toThrow('no pages');unchanged();
 rmSync(join(a.root,'design/flows/checkout.json'));
 await expect(updateShare(a.root,first.name,run)).rejects.toThrow('Flow not found');unchanged();
 const all=JSON.parse(records());all['s-legacy']={...all[first.name],share:{page:'design/pages/Home.tsx'}};
 writeFileSync(join(publisher.root,'sites.json'),JSON.stringify(all));
 await expect(updateShare(a.root,'s-legacy',run)).rejects.toThrow('not found');
 }finally{if(oldHome===undefined)delete process.env.CDESIGN_HOME;else process.env.CDESIGN_HOME=oldHome;}
});
