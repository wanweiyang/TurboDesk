import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { webcrypto as crypto } from 'node:crypto';

const source = readFileSync(new URL('../ui/router.js',import.meta.url),'utf8');
class Node {
  constructor(tag,text='') { this.tag=tag; this.text=text; this.children=[]; }
  setAttribute(k,v) { this[k]=v; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children=children; }
  nodes() { return [this,...this.children.flatMap(n=>n.nodes())]; }
  click() { assert.ok(!this.disabled); return this.onclick(); }
}
function setup(store=new Map()) {
  const panel=new Node('section'), window={}, changes=[], copied=[], errors=[];
  const providers=['one','two'].map(id=>({id,name:id,enabled:true,openai:`https://${id}.example/v1`}));
  const sessions=providers.map(p=>({key:`secret-${p.id}`,channels:new Map([['openai',{model:`model-${p.id}`,ids:['a','b']}]])}));
  let tick;
  const action=(text,onclick)=>Object.assign(new Node('button',text),{onclick});
  runInNewContext(source,{window,document:{getElementById:id=>{ assert.equal(id,'router'); return panel; }},crypto,
    el:(...args)=>new Node(...args),action,providers,session:p=>sessions[providers.indexOf(p)],
    copyButton:(value,label)=>action(label,()=>copied.push(value)),ask:async()=>true,toast:msg=>errors.push(msg),
    invoke:async(name,{change})=>{ assert.equal(name,'router'); changes.push(change); return {enabled:change.enabled!==false}; },
    localStorage:{getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v)},setInterval:(f,ms)=>{assert.equal(ms,30000);tick=f;},clearInterval:()=>{tick=null;}});
  window.TDRouter.render();
  const find=label=>panel.nodes().find(n=>n['aria-label']===label) || panel.nodes().find(n=>n.text===label);
  return {changes,copied,store,sessions,panel,find,errors,click:label=>find(label).click(),tick:()=>tick()};
}

test('explicit activation, ordered candidates, lease renewal and credential-free draft',async()=>{
  const {click,changes,panel,find,copied,store,sessions,tick}=setup();
  click('添加候选');click('添加候选');click('下移');
  const alias=find('模型别名');alias.value='local';alias.oninput();
  const toggle=panel.nodes().find(n=>n.type==='checkbox');toggle.checked=true;toggle.onchange();
  click('生成本机令牌');click('复制令牌');
  assert.match(copied[0],/^[0-9a-f]{64}$/);
  assert.equal(changes.length,0);
  await click('启用路由');
  assert.equal(changes[0].token,copied[0]);assert.equal(changes[0].alias,'local');assert.equal(changes[0].fallback,true);
  assert.equal(changes[0].candidates[0].provider,'two');assert.equal(changes[0].candidates[0].key,'secret-two');
  assert.equal(changes[0].candidates[1].base,'https://one.example/v1');
  assert.ok(find('添加候选').disabled);
  await tick();assert.equal(changes[1].renew,copied[0]);
  sessions[0].key='';await tick();assert.equal(changes[2].enabled,false);
  assert.ok(!find('复制令牌'));
  const saved=[...store.values()].join('');
  assert.ok(!saved.includes('secret-') && !saved.includes(copied[0]) && !saved.includes('https:'));
  const next=setup(store);assert.equal(next.changes.length,0);assert.equal(next.find('模型别名').value,'local');
  assert.equal(next.find('候选 1 模型 ID').value,'model-two');
});

test('locked providers cannot activate and UI uses native transport only',async()=>{
  assert.doesNotMatch(source,/\b(fetch|XMLHttpRequest|WebSocket|EventSource|innerHTML|eval)\b/);
  const {click,changes,sessions,errors}=setup();
  sessions[0].key='';click('添加候选');await click('启用路由');
  assert.equal(changes.length,0);assert.match(errors[0],/解锁/);
});
