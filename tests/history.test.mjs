import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {webcrypto as crypto} from 'node:crypto';

const source = readFileSync(new URL('../ui/history.js',import.meta.url),'utf8');
const key = 'turbodesk:history:v1';
const pair = (q,a) => [{role:'user',content:q},{role:'assistant',content:a}];
const conversation = messages => ({node:'example',wire:'openai',model:'test-model',messages});
function el(tag,textContent='',className='') {
  return {tag,textContent,className,children:[],value:'',
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; this.textContent = ''; },
    setAttribute(k,v) { this[k] = v; }};
}
const action = (label,onclick,cls) => Object.assign(el('button',label,cls),{onclick});
const walk = node => typeof node === 'string' ? [] : [node,...node.children.flatMap(walk)];
const text = node => typeof node === 'string' ? node : node.textContent + node.children.map(text).join('');
function boot(store = new Map()) {
  const root = el('section'), dialog = [], copied = [], resumed = [], exports = [], notices = [];
  const window = {restoreThread:async item => { resumed.push(item); return true; },
    exportText:async (name,value) => { exports.push({name,value}); return name; }};
  const localStorage = {getItem:k => store.get(k) ?? null,setItem:(k,v) => store.set(k,v),removeItem:k => store.delete(k)};
  runInNewContext(source,{window,crypto,el,action,document:{getElementById:id => { assert.equal(id,'history'); return root; }},
    providers:[{id:'example',name:'Provider',key:'private-provider-field'}],sessions:new Map([['example',{key:'active-secret'}]]),
    localStorage,copyButton:(str,label) => action(label,() => copied.push(str)),
    ask:async (title,detail) => { dialog.push({title,detail}); return window.confirmed; },toast:msg => notices.push(msg)});
  const api = window.TDHistory;
  api.render();
  const click = label => {
    const button = walk(root).find(x => x.tag === 'button' && x.textContent === label);
    assert.ok(button && !button.disabled, label);
    return button.onclick();
  };
  return {root,api,dialog,click,window,store,localStorage,copied,resumed,exports,notices,
    state:() => JSON.parse(store.get(key)),enable:() => { window.confirmed = true; return click('开启记录'); }};
}

test('opt-in is explicit, isolated from the vault, and never backfills private turns',async () => {
  const app = boot(), messages = pair('private','before consent');
  app.api.record(conversation(messages));
  await app.click('开启记录');
  assert.match(app.dialog[0].detail,/明文/);
  assert.equal(app.store.size,0);
  app.store.set('vault','untouched');
  await app.enable();
  messages.push(...pair('public','after consent'));
  messages.at(-1).key = 'message-field';
  app.api.record({...conversation(messages),key:'request-field'});
  assert.deepEqual(app.state().items[0].messages,pair('public','after consent'));
  assert.doesNotMatch(app.store.get(key),/private|request-field|active-secret/);
  for (const token of ['active-secret','sk-12345678901234','Bearer 1234567890']) {
    app.api.record(conversation(pair(token,'answer')));
  }
  assert.equal(app.state().items.length,1);
  await app.click('停止记录');
  app.api.record(conversation(pair('stopped','stopped')));
  assert.doesNotMatch(app.store.get(key),/stopped/);
  await app.click('清空历史');
  assert.deepEqual(app.state(),{enabled:false,items:[]});
  assert.equal(app.store.get('vault'),'untouched');
});

test('restart, full-text search, preview, resume, continuation, export and delete',async () => {
  const first = boot();
  await first.enable();
  const messages = pair('<img src=x>','One');
  first.api.record(conversation(messages));
  messages.push(...pair('two','**Needle**'));
  first.api.record(conversation(messages));
  first.api.record(conversation(pair('unrelated','third')));
  const app = boot(first.store);
  app.window.confirmed = true;
  const search = walk(app.root).find(e => e.type === 'search');
  search.value = 'needle'; search.oninput();
  assert.equal(walk(app.root).filter(e => e.tag === 'article').length,1);
  const preview = walk(app.root).find(e => e.tag === 'details');
  preview.open = true; preview.ontoggle();
  assert.match(text(preview),/Needle/);
  assert.ok(!walk(preview).some(e => e.tag === 'img'));
  await app.click('导出文本');
  assert.match(app.exports[0].name,/^TurboDesk-\d+\.txt$/);
  assert.match(app.exports[0].value,/\*\*Needle\*\*/);
  await app.click('继续对话');
  const restored = app.resumed[0];
  assert.deepEqual(JSON.parse(JSON.stringify(restored)),conversation(messages));
  restored.messages.push(...pair('next','four'));
  app.api.record(restored);
  assert.equal(app.state().items.length,2);
  assert.equal(app.state().items[0].messages.length,6);
  app.api.render();
  app.window.confirmed = false;
  await app.click('删除');
  assert.equal(app.state().items.length,2);
  app.window.confirmed = true;
  await app.click('删除');
  restored.messages.push(...pair('fresh','only'));
  app.api.record(restored);
  assert.deepEqual(app.state().items[0].messages,pair('fresh','only'));
});

test('bounded storage, failed writes and invalid records preserve existing data',async () => {
  const app = boot();
  await app.enable();
  for (let i=0; i<102; i++) app.api.record(conversation(pair('same',String(i))));
  assert.equal(app.state().items.length,100);
  assert.equal(app.state().items.at(-1).messages[1].content,'2');
  for (let i=0; i<2; i++) app.api.record(conversation(pair('large','x'.repeat(500000))));
  assert.equal(app.state().items.length,1);
  const before = app.store.get(key);
  app.api.record(conversation(pair('oversize','x'.repeat(1000000))));
  assert.equal(app.store.get(key),before);
  app.localStorage.setItem = () => { throw Error('quota'); };
  app.api.record(conversation(pair('small','x')));
  assert.equal(app.store.get(key),before);
  assert.equal(app.notices.length,2);
  app.store.set(key,'{"enabled":true,"items":[null]}');
  app.api.render();
  assert.match(text(app.root),/无法读取/);
  app.window.confirmed = true;
  await app.click('重置历史');
  assert.equal(app.store.size,0);
});

test('Markdown is inert, supports tables, inline emphasis, lists, quotes and literal code copying',() => {
  const {api,copied} = boot(), body = el('div','old');
  const code = '<script>alert(1)</script>\n  **literal**';
  api.markdown(body,['# Title','| **Name** | `const` |','|:---|---:|','| *ok* | a\\|b |',
    '- ~~done~~','> <img onerror=alert(1)>','[x](javascript:alert(1))','```js',code,'```'].join('\r\n'));
  const nodes = walk(body), tags = nodes.map(e => e.tag);
  for (const tag of ['h1','table','strong','code','em','del','li','blockquote','pre']) assert.ok(tags.includes(tag),tag);
  assert.equal(tags.filter(t => t === 'td').length,2);
  assert.ok(!tags.some(t => ['a','img','script'].includes(t)));
  assert.match(text(body),/a\|b/);
  nodes.find(n => n.textContent === '复制代码').onclick();
  assert.deepEqual(copied,[code]);
  api.markdown(body,'~~~\n<unclosed>');
  assert.equal(text(walk(body).find(e => e.tag === 'pre')),'<unclosed>');
  assert.doesNotMatch(source,/\b(?:innerHTML|outerHTML|insertAdjacentHTML|fetch|eval)\b/);
});
