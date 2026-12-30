// No browser, Tauri install, network, OS keychain or personal data needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { webcrypto as crypto, randomUUID } from 'node:crypto';

const read = file => readFileSync(new URL(`../ui/${file}`,import.meta.url),'utf8');
const source = read('app.js'), html = read('index.html');
class Element {
  constructor() { this.children = []; this.value = this.textContent = ''; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(key,value) { this[key] = value; }
  focus() {}
  click() { if (!this.disabled) return this.onclick(); }
  showModal() { this.open = true; }
  close(value) { this.open = false; this.returnValue = value; this.onclose?.(); }
  input(value) { this.value = value; this.oninput?.(); }
}
const tick = () => new Promise(resolve => setImmediate(resolve));
async function setup(mock = {}, platform = 'Linux', clock = performance, integrated=false) {
  const elements = new Map(), store = new Map(), calls = [], events = {};
  for (const [attrs,id] of html.matchAll(/<[^>]*?\bid="([^"]+)"[^>]*>/g)) {
    assert.ok(!elements.has(id),`Duplicate element: ${id}`);
    elements.set(id,Object.assign(new Element(),{hidden:attrs.includes(' hidden'),disabled:attrs.includes(' disabled'),type:attrs.match(/type="(.*?)"/)?.[1]}));
  }
  const get = id => { assert.ok(elements.has(id),`Missing element: ${id}`); return elements.get(id); };
  const commands = {
    provider_keys:()=>({}),
    settings: () => ({version:'v1',providers:['crs','ohmytoken'].map(id=>({id,name:id,openai:`https://${id}.example/v1`,anthropic:`https://${id}.example`,enabled:true,keepalive:true}))}), autostart: ({enabled}) => !!enabled,
    metrics: () => ({routes:{crs:{requests:3}},probes:{crs:{warm_ms:10}}}),
    ...mock
  };
  const invoke = async (name,args) => {
    calls.push({name,args});
    assert.ok(commands[name],`Unexpected IPC: ${name}`);
    return commands[name](args);
  };
  const window = {__TAURI__:{core:{invoke,Channel:class {}}},crypto,addEventListener:(name,cb) => {events[name]=cb;}};
  const context = {window,navigator:{platform},document:{getElementById:get,createElement:()=>new Element(),addEventListener(){}},
    crypto, TextEncoder, TextDecoder, URL, atob, btoa, performance:clock, setInterval(){}, clearInterval(){}, setTimeout(){}, clearTimeout(){},
    localStorage:{getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)}};
  runInNewContext(source,context,{filename:'app.js'});
  if(integrated)for(const [,file] of html.matchAll(/<script defer src="([^"]+)"/g))if(file!=='app.js')runInNewContext(read(file),context,{filename:file});
  await tick();
  return {get,calls,store,events,window,click:id=>get(id).click(),input:(id,value)=>get(id).input(value)};
}

test('desktop integration: routed pages, unified models, plugin templates and assistant stay under user control',async()=>{
  const {click,get,input,calls,store}=await setup({island:()=>false,update_status:()=>({configured:false,current:'1.3.0'}),tools:()=>({}),usage:()=>({rows:[],durable:true}),models:({node})=>[node+'-model'],chat:args=>args.onText.onmessage('**诊断完成**')},'Linux',performance,true);
  const children=e=>[e,...(e.children||[]).flatMap(children)];
  const button=(id,text)=>children(get(id)).find(e=>e.textContent===text);
  for(const name of ['history','usage','tools','router','studio','options','board']){click('nav-'+name);await tick();assert.equal(get(name).hidden,false);}
  assert.ok(button('tools','Claude Code'));assert.ok(button('tools','Codex CLI'));
  assert.ok(button('router','添加候选'));assert.ok(button('history','开启记录'));
  input('key',randomUUID());get('nodes').children[1].click();input('key',randomUUID());click('choose');
  get('model-scope').value='all';get('model-scope').onchange();await click('query');
  assert.equal(calls.filter(c=>c.name==='models').length,4);
  assert.ok(button('catalog','crs-model'));assert.ok(button('catalog','ohmytoken-model'));
  button('catalog','☆').click();assert.ok(store.get('turbodesk:stars:1'));
  click('only-stars');assert.equal(get('catalog').children.length,1);
  assert.doesNotMatch(html,/id="(manual|unified)"/);
  button('catalog','对话').click();input('draft','本地测试');click('prompt-plugin');
  const ext=get('studio').children[1];ext.children[2].input('自定义');ext.children[3].input('请检查：{{input}}');
  button('studio','保存插件').click();assert.ok(store.get('turbodesk:extensions:1'));button('studio','使用').click();
  assert.equal(calls.some(c=>c.name==='chat'),false);
  const run=button('studio','询问助手').click();click('yes');await run;
  const request=calls.find(c=>c.name==='chat');assert.equal(request.args.messages[0].content,'请检查：本地测试');assert.equal(request.args.messages.length,1);
  assert.ok(button('studio','诊断完成'));assert.equal(calls.some(c=>c.name==='transcribe'),false);
});

test('connection center opens the board, keeps the selected node and route shortcuts',async()=>{
  const {get,click,input}=await setup();
  const sidebar=html.match(/<nav[^>]*>([\s\S]*?)<\/nav>/)[1];
  assert.equal((sidebar.match(/<button/g)||[]).length,8);
  assert.doesNotMatch(sidebar,/nav-(access|models|proxy|monitor|usage)"/);
  click('nav-connect');assert.equal(get('board').hidden,false);
  assert.doesNotMatch(html,/id="(?:nav-)?(?:access|models)"/);
  get('nav-board').onkeydown({key:'ArrowRight',preventDefault(){}});assert.equal(get('proxy').hidden,false);
  click('nav-board');assert.equal(get('board-grid').children.length,3);
  get('preset-list').children[1].click();assert.equal(get('openai').value,'https://api.openai.com/v1');click('dismiss');
  get('board-grid').children[0].children[0].children[1].click();assert.equal(get('credentials').hidden,false);
  get('nodes').children[1].click();input('key',randomUUID());click('wire-anthropic');
  click('to-models');input('search','astra');click('nav-proxy');
  assert.equal(get('nav-connect')['aria-current'],'page');
  assert.equal(get('nav-proxy')['aria-selected'],'true');
  assert.equal(get('proxy-list').children[0].children[0].children[0].textContent,'ohmytoken');
  click('nav-data');assert.equal(get('monitor').hidden,false);assert.equal(get('probe').hidden,false);
  assert.equal(get('tabs-connect').hidden,true);
  get('nav-monitor').onkeydown({key:'ArrowRight',preventDefault(){}});
  assert.equal(get('usage').hidden,false);assert.equal(get('probe').hidden,true);
  click('nav-connect');assert.equal(get('board').hidden,false);
  click('choose');assert.equal(get('search').value,'');
  assert.equal(get('use').hidden,true);
  assert.equal(get('wire-anthropic')['aria-pressed'],'true');
  click('nav-data');assert.equal(get('nav-usage')['aria-selected'],'true');
  click('gateway');assert.equal(get('proxy').hidden,false);
  get('proxy-list').children[0].children[0].children[4].click();
  assert.equal(get('provider-name').textContent,'ohmytoken');
  assert.equal(get('connection').open,true);
});

test('data center keeps usage accessible with no providers and explains legacy gateway',async()=>{
  const {get,click}=await setup({settings:()=>({providers:[],version:'empty'}),island:()=>false,
    update_status:()=>({configured:false}),usage:()=>{throw '请先更新本机独立网关到 1.3.0';}},'Linux',performance,true);
  click('nav-data');assert.equal(get('empty').hidden,false);assert.equal(get('tabs-data').hidden,false);
  click('nav-usage');await tick();assert.equal(get('empty').hidden,true);
  assert.match(get('usage').children[0].textContent,/需要 1.3.0 网关/);
  click('nav-monitor');assert.equal(get('empty').hidden,false);
});

test('local assets and text-only rendering; only Tauri command transport', () => {
  assert.doesNotMatch(html,/(src|href)="(?:https?:|\/\/)|\son\w+=/i);
  assert.doesNotMatch(read('style.css'),/@import|url\(https?:/i);
  assert.doesNotMatch(source,/\b(fetch|XMLHttpRequest|WebSocket|EventSource|innerHTML|outerHTML|sessionStorage|eval)\b/);
  assert.match(html,/type="password" id="key"/);
});

test('provider file survives fresh sessions, isolates nodes and supports explicit removal',async()=>{
  const records={}, mock={provider_keys:({request:r})=>{
    if(r.action==='load') return {...records};
    if(r.action==='save')records[r.node]=r.key;
    if(r.action==='delete')delete records[r.node];
  }};
  const first=await setup(mock),key=randomUUID();first.click('current');
  first.input('key',key);await first.get('key').onblur();
  assert.equal(first.get('saved').textContent,'已保存到本机');assert.equal(first.store.size,0);
  const next=await setup(mock);next.click('current');assert.equal(next.get('key').value,key);
  next.get('nodes').children[1].click();assert.equal(next.get('key').value,'');
  next.get('nodes').children[0].click();const remove=next.click('disk-remove');next.click('yes');await remove;
  const last=await setup(mock);last.click('current');assert.equal(last.get('key').value,'');
});

test('per-node WebCrypto vault roundtrip, wrong node, deletion and explicit macOS import', async () => {
  const secret = randomUUID(), phrase = randomUUID();
  const {get,click,input,calls,store} = await setup({legacy_key:()=>secret},'MacIntel');
  click('current');
  assert.equal(get('legacy').hidden,false);
  assert.ok(!calls.some(c=>c.name==='legacy_key'));
  await click('legacy');
  assert.equal(get('key').value,secret);
  assert.equal(store.size,0);
  input('pass',phrase);
  await click('save-key');
  const name = 'turbodesk:v1:crs', record = store.get(name);
  assert.equal(JSON.parse(record).v,1);
  assert.ok(!record.includes(secret) && !record.includes(phrase));
  assert.ok(!JSON.stringify(calls).includes(phrase));
  assert.equal(get('pass').value,'');
  click('forget');
  store.set('turbodesk:v1:ohmytoken',record);
  get('nodes').children[1].click();click('current');
  input('pass',phrase); await click('unlock');
  assert.equal(get('key').value,'');
  get('nodes').children[0].click();click('current');
  input('pass',phrase); await click('unlock');
  assert.equal(get('key').value,secret);
  const deleting = click('delete-key'); click('yes'); await deleting;
  assert.equal(get('key').value,'');
  assert.ok(!store.has(name));
});

test('partial search never selects an ID; exact selection keeps assistant draft and remembers route',async()=>{
  const {click,get,input,store,calls}=await setup({models:()=>['alpha-mini','alpha-plus'],island:()=>false,update_status:()=>({configured:false})},'Linux',performance,true);
  click('current');input('key',randomUUID());click('wire-anthropic');await click('discover');
  const enter=()=>get('search').onkeydown({key:'Enter',preventDefault(){}});
  input('search','alpha');enter();assert.ok(get('connection').open);
  assert.ok(!store.has('td:model:crs:anthropic'));
  input('search','alpha-mini');enter();assert.equal(get('choose').textContent,'alpha-mini');
  click('nav-studio');get('studio').children[0].children[2].input('保留内容');
  get('studio').children[0].children[5].children[0].click();
  get('connection-wires').children[0].click();
  input('search','partial');
  const escape=()=>get('search').onkeydown({key:'Escape',preventDefault(){}});
  escape();assert.equal(get('search').value,'');assert.ok(get('connection').open);
  escape();assert.equal(get('connection').open,false);
  assert.equal(get('studio').children[0].children[2].value,'保留内容');
  assert.equal(get('wire-anthropic')['aria-pressed'],'true');
  get('studio').children[0].children[5].children[0].click();
  input('search','alpha-plus');enter();
  assert.equal(get('studio').hidden,false);
  assert.equal(get('studio').children[0].children[2].value,'保留内容');
  assert.equal(store.get('td:model:crs:anthropic'),'alpha-plus');
  assert.equal(store.get('td:wire:crs'),'anthropic');
  assert.equal(store.get('td:last-provider'),'crs');
  assert.equal(calls.some(c=>c.name==='chat'),false);
});

test('model discovery, filter, streaming history, cancellation and isolation', async () => {
  const requests = [];
  let finish;
  const {get,click,input,events} = await setup({
    models: ({node,anthropic}) => node==='crs' && anthropic ? ['alpha','beta','beta'] : [],
    chat: args => {
      requests.push(args);
      args.onText.onmessage('回复');
      args.onText.onmessage('完成');
      if (requests.length===2) return new Promise(resolve=>{finish=resolve;});
    },cancel:()=>finish()
  });
  click('current');
  assert.equal(get('legacy').hidden,true);
  input('key',randomUUID()); click('wire-anthropic');
  await click('discover');
  assert.equal(get('catalog').children.length,2);
  input('search','BET');
  assert.equal(get('catalog').children.length,1);
  get('catalog').children[0].children[1].children[1].click();
  input('draft','一'); await click('send');
  assert.equal(requests[0].model,'beta');
  assert.equal(requests[0].anthropic,true);
  input('draft','二'); const pending = click('send');
  assert.equal(get('stop').hidden,false);
  assert.equal(get('messages').children.at(-1).children[1].textContent,'回复完成');
  await click('stop'); await pending;
  assert.equal(get('speed-rate').textContent,'— tok/s');
  assert.equal(get('speed-rounds').textContent,'1 轮');
  requests[1].onText.onmessage('过期回复');
  input('draft','三'); await click('send');
  assert.deepEqual(Array.from(requests[2].messages,m=>m.content),['一','回复完成','三']);
  click('wire-openai');
  assert.equal(get('messages').children.length,0);
  click('choose'); input('search','manual-id'); click('use');
  input('draft','四'); await click('send');
  assert.equal(requests[3].messages.length,1);
  assert.equal(requests[3].model,'manual-id');
  click('current'); input('key',randomUUID()); click('wire-anthropic'); click('nav-chat');
  assert.equal(get('messages').children.length,0);
  events.pagehide(); click('current');
  assert.equal(get('key').value,'');
});

test('chat footer measures this turn only, with honest fallbacks and model isolation', async () => {
  let time=0,turn=0;
  const {get,click,input,calls}=await setup({chat:({onText})=>{
    turn++;time+=300;onText.onmessage('你');
    assert.equal(get('speed-first').textContent,'300 ms');
    if(turn!==3){time+=500;onText.onmessage('好呀');}
    time+=200;
    if(turn===1)return {streamed:true,output:21,input:100,cached:80};
    if(turn===3)return {streamed:false,output:1};
  }},'Linux',{now:()=>time});
  click('current');input('key',randomUUID());click('choose');input('search','one');click('use');
  input('draft','一');await click('send');
  assert.equal(get('speed-rate').textContent,'40.0 tok/s');
  assert.equal(get('speed-output').textContent,'21 tok');
  assert.equal(get('speed-time').textContent,'1.00 s');
  assert.equal(get('speed-cache').textContent,'缓存命中 80%');
  click('choose');input('search','two');click('use');
  assert.equal(get('speed-rounds').textContent,'0 轮');
  assert.equal(get('speed-cache').hidden,true);
  input('draft','二');await click('send');
  assert.equal(get('speed-rate').textContent,'4.0 字符/s');
  assert.equal(get('speed-output').textContent,'3 字符');
  input('draft','三');await click('send');
  assert.equal(get('speed-first').textContent,'—');
  assert.equal(get('speed-rate').textContent,'— tok/s');
  assert.equal(get('speed-rounds').textContent,'2 轮');
  assert.equal(calls.filter(c=>c.name==='chat').length,3);
  const clear=click('clear-chat');click('yes');await clear;
  assert.equal(get('speed-output').textContent,'—');
});

test('a late model response never reappears after the key changes', async () => {
  let complete;
  const {get,click,input} = await setup({models:()=>new Promise(resolve=>{complete=resolve;})});
  click('current'); input('key',randomUUID()); const pending = click('discover');
  click('current'); input('key',randomUUID()); click('choose');
  complete(['obsolete']); await pending;
  assert.equal(get('catalog').children.length,0);
});

test('versioned provider edits, validation, presets, copy and operational IPC', async () => {
  let providers = [], version = 0;
  const {get,click,input,calls} = await setup({
    settings:({change})=>{
      if (change) {
        assert.equal(change.version,String(version++));
        const {action,version:ignored,...p} = change;
        if (action==='add') providers = [{...p,id:'api-local'}];
        if (action==='update') providers = [{...providers[0],...p}];
        if (action==='delete') providers = [];
      }
      return {version:String(version),providers};
    },copy:()=>{},probe:()=>{}
  });
  assert.equal(get('nodes').children.length,0);
  assert.equal(get('empty').hidden,true);
  assert.equal(get('start').textContent,'＋ 添加服务商');
  click('start'); input('name','Test'); input('openai','https://one.example/v1'); input('anthropic','https://two.example');
  await click('apply'); assert.equal(version,0);
  get('preset').value='1'; get('preset').onchange(); await click('apply');
  click('current');assert.equal(get('provider-name').textContent,'DeepSeek');
  await get('endpoints').children[1].children[1].click();
  assert.equal(calls.at(-1).args.text,'http://127.0.0.1:8787/api-local/v1');
  click('edit'); input('name','renamed'); get('enabled').checked = get('keepalive').checked = false;
  await click('apply'); click('current');assert.equal(get('provider-name').textContent,'renamed');
  assert.equal(get('key').disabled,true); assert.equal(providers[0].keepalive,false);
  click('edit'); const deleting = click('delete-provider'); click('yes'); await deleting;
  assert.equal(get('nodes').children.length,0);
  click('nav-monitor');
  assert.equal(get('metrics').children.length,0);
  assert.equal(get('empty').hidden,false);
  assert.equal(get('probe').hidden,true);
  click('nav-options'); get('autostart').checked=true; await get('autostart').onchange();
  assert.equal(calls.at(-1).args.enabled,true);
});

test('onboarding queries only on request, binds model and keeps the key out of provider settings',async()=>{
  const secret=randomUUID(),pass=randomUUID();let added,chosen;
  const {get,click,input,calls,store,window}=await setup({settings:({change})=>{
    if(change)added={...change,id:'local'};
    return {version:'v1',providers:added?[added]:[]};
  },discover_models:({request})=>{assert.equal(request.key,secret);assert.equal(request.wire,'anthropic');return {ids:['a','b']};}});
  window.openProviderForTool('anthropic',v=>{chosen=v;});
  input('name','My provider');input('anthropic','https://one.example');input('new-key',secret);
  assert.equal(calls.some(c=>c.name==='discover_models'),false);
  await click('new-refresh');assert.equal(get('new-list').children.length,2);
  get('new-list').children[1].click();get('new-remember').checked=true;get('new-remember').onchange();input('new-pass',pass);
  await click('apply');assert.equal(chosen.node,'local');assert.equal(chosen.model,'b');assert.equal(get('tools').hidden,false);
  assert.ok(!JSON.stringify(added).includes(secret));assert.ok(!JSON.stringify(calls).includes(pass));
  assert.equal(get('new-key').value,'');assert.equal(get('new-pass').value,'');
  assert.equal(store.get('td:model:local:anthropic'),'b');assert.ok(!store.get('turbodesk:v1:local').includes(secret));
  click('home');assert.match(get('choose').textContent,/^b$/);
});

test('changing a draft endpoint clears its secret and ignores stale discovery results',async()=>{
  let release;const {click,input,get}=await setup({discover_models:()=>new Promise(r=>release=r)});
  click('add');input('openai','https://one.example/v1');input('new-key',randomUUID());
  const pending=click('new-refresh');input('openai','https://two.example/v1');release({ids:['late']});await pending;
  assert.equal(get('new-key').value,'');assert.equal(get('new-list').children.length,0);
  click('dismiss');assert.equal(get('editor').open,false);
});

test('proxy center copies stable URLs and probes only the chosen provider',async()=>{
  const {get,click,calls}=await setup({copy:()=>{},probe:()=>{},metrics:()=>({probes:{ohmytoken:{checked:'2026-01-01T00:00:00Z',reused:true,warm_ms:77,status:405,protocol:'HTTP/2.0'}}})});
  click('nav-proxy');
  const cards=get('proxy-list').children;
  assert.equal(cards.length,2);
  const [,openai,anthropic,line]=cards[1].children;
  assert.equal(anthropic.children[1].textContent,'转发到 → https://ohmytoken.example/v1/messages');
  await openai.children[0].children[2].click();
  assert.equal(calls.at(-1).args.text,'http://127.0.0.1:8787/ohmytoken/v1');
  await line.children[1].click();
  assert.equal(calls.find(c=>c.name==='probe').args.node,'ohmytoken');
  assert.match(line.children[0].textContent,/77.0 ms · 复用 · HTTP\/2.0 · HTTP 405/);
  click('nav-monitor');await click('probe');assert.equal(calls.filter(c=>c.name==='probe').at(-1).args.node,null);
});

test('route comparison selects the winner without saving, isolates changes and rejects stale results',async()=>{
  let saved,fastest='socks5';
  const p={id:'a',name:'A',enabled:true,openai:'https://a.example/v1',anthropic:''};
  const {get,click,calls,input}=await setup({
    settings:({change})=>{if(change)saved=change;return {providers:[{...p,proxy:saved?.proxy}],version:'1'};},
    compare_routes:()=>({fastest,results:['direct','http','socks5'].map(mode=>({mode,success:fastest?3:0,ms:fastest?100:0}))})
  });
  const open=()=>get('proxy-list').children[0].children.at(-1).children[2].click();
  click('nav-proxy');open();await click('compare-run');
  assert.equal(get('compare-save').disabled,true);
  await click('compare-auto');assert.equal(calls.filter(c=>c.name==='compare_routes').length,1);
  assert.equal(get('compare-rows').children[2].children[0].checked,true);assert.equal(saved,undefined);
  input('compare-port','8888');assert.equal(get('compare-save').disabled,true);
  await click('compare-auto');await click('compare-save');
  assert.equal(saved.id,'a');assert.equal(saved.proxy.mode,'socks5');assert.equal(saved.proxy.port,8888);
  assert.equal(get('proxy').hidden,false);open();fastest='';await click('compare-auto');
  assert.equal(get('compare-save').disabled,true);assert.match(get('compare-status').textContent,/保留原设置/);
  click('compare-close');assert.equal(calls.filter(c=>c.name==='settings'&&c.args.change).length,1);
});

test('optional relay presets can be added repeatedly and removed without returning', async () => {
  let providers=[],serial=0;
  const {get,click,calls}=await setup({settings:({change})=>{
    if(change?.action==='add') providers=[...providers,{...change,id:`api-${++serial}`}];
    if(change?.action==='delete') providers=providers.filter(p=>p.id!==change.id);
    return {version:'v',providers};
  },probe:()=>{}});
  for(const name of ['CRS','OhMyToken','CRS']) {
    click('add'); const preset=get('preset');
    preset.value=preset.children.find(x=>x.textContent===name).value;preset.onchange();
    await click('apply');get('board-grid').children[serial-1].children[0].children[1].click();assert.equal(get('provider-name').textContent,name);
    assert.equal(get('empty').hidden,true);
    assert.equal(get('endpoints').children[1].children[0].textContent,`http://127.0.0.1:8787/api-${serial}/v1`);click('connection-close');
  }
  click('nav-monitor');await click('probe');assert.ok(calls.some(c=>c.name==='probe'));
  assert.equal(get('metrics').children.length,3);
  click('nav-connect');
  for(let i=0;i<3;i++){get('board-grid').children[0].children[0].children[2].click();const deleting=click('delete-provider');click('yes');await deleting;}
  await click('retry');assert.equal(get('nodes').children.length,0);
  assert.equal(get('board-grid').children.length,1);assert.equal(get('board').hidden,false);
});

test('outbound HTTP/SOCKS5 settings keep passwords out of provider metadata and allow replacing or clearing', async () => {
  let providers=[], version=0;
  const {get,click,input,calls}=await setup({settings:({change})=>{
    if(change){
      assert.equal(change.version,String(version));
      version++;
      let {version:ignored,proxyPassword,action,...fields}=change;
      if(action==='add') providers=[...providers,{...fields,id:'api-local',proxyHasPassword:!!proxyPassword}];
      if(action==='update') {
        const old=providers[0];
        const proxy=fields.proxy ?? old.proxy;
        const hasPassword=proxy?.mode==='direct' ? false : proxyPassword===undefined ? old.proxyHasPassword : !!proxyPassword;
        providers=[{...old,...fields,proxy,proxyHasPassword:hasPassword}];
      }
    }
    return {version:String(version),providers};
  },copy:()=>{}});
  click('add');
  input('name','Proxy Node'); input('openai','https://api.example/v1');
  get('proxy-mode').value='socks5'; get('proxy-mode').onchange();
  assert.equal(get('proxy-fields').hidden,false);
  input('proxy-host','127.0.0.1'); input('proxy-port','1080'); input('proxy-user','alice'); input('proxy-pass','proxy-secret');
  await click('apply');
  let sent=calls.filter(c=>c.name==='settings').at(-1).args.change;
  assert.equal(JSON.stringify(sent.proxy),JSON.stringify({mode:'socks5',host:'127.0.0.1',port:1080,username:'alice'}));
  assert.equal(sent.proxyPassword,'proxy-secret');
  click('current');assert.equal(get('provider-name').textContent,'Proxy Node');
  assert.match(get('identity').textContent,/出站 SOCKS5 · 127\.0\.0\.1:1080 · alice/);
  click('nav-proxy');
  assert.match(get('proxy-list').children[0].children[0].children[2].textContent,/出站 SOCKS5/);
  click('current'); click('edit');
  assert.equal(get('proxy-pass').value,'');
  assert.equal(get('proxy-clear-label').hidden,false);
  input('name','Proxy Node 2');
  await click('apply');
  sent=calls.filter(c=>c.name==='settings').at(-1).args.change;
  assert.equal(Object.hasOwn(sent,'proxyPassword'),false);
  assert.equal(providers[0].proxyHasPassword,true);
  click('edit');
  get('proxy-mode').value='direct'; get('proxy-mode').onchange();
  assert.equal(get('proxy-fields').hidden,true);
  await click('apply');
  sent=calls.filter(c=>c.name==='settings').at(-1).args.change;
  assert.equal(JSON.stringify(sent.proxy),JSON.stringify({mode:'direct'}));
  assert.equal(providers[0].proxyHasPassword,false);
  click('current');assert.equal(get('identity').textContent.includes('出站 直连'),true);
});
