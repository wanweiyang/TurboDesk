import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../ui/usage.js',import.meta.url),'utf8');
const el = (tag,textContent='',className='') => ({tag,textContent,className,children:[],style:{},
  append(...items){ this.children.push(...items); },
  replaceChildren(...items){ this.children = items; }
});
const flatten = node => [node,...node.children.flatMap(flatten)];
function setup(load) {
  const root = el('section'), saved = [], notifications = [];
  const window = {exportText:async (...args) => { saved.push(args); return 'report.csv'; }};
  const context = {window,document:{getElementById(id){ assert.equal(id,'usage'); return root; }},
    providers:[{id:'alpha',name:'甲'}],el,action:(title,onclick) => Object.assign(el('button',title),{onclick}),
    invoke(name){ assert.equal(name,'usage'); return load(); },toast:msg => notifications.push(msg)};
  runInNewContext(source,context);
  const get = text => flatten(root).find(node => node.tag !== 'option' && node.textContent === text);
  const change = (label,value) => {
    const input = get(label).children[0];
    input.value = value;
    input.onchange();
  };
  return {get,change,saved,notifications,render:window.TDUsage.render};
}

function row(overrides = {}) {
  const now = new Date();
  const date = [now.getFullYear(),now.getMonth()+1,now.getDate()].map(n => String(n).padStart(2,'0')).join('-');
  return {date,provider:'alpha',model:'a',protocol:'chat',requests:1,failures:0,reported:1,input:20,output:3,cached:8,cache_write:1,...overrides};
}

test('filters, cache accounting, and filtered CSV with only known fields',async () => {
  const rows = [row({ignored:'secret'}),row({provider:'beta',protocol:'messages'}),row({date:'2000-01-01',model:'b'})];
  const {render,change,get,saved} = setup(() => ({rows,durable:true}));
  await render();
  assert.ok(get('46'));
  change('时间范围','');
  assert.ok(get('69'));
  change('服务商','alpha');
  assert.ok(get('46'));
  change('模型','a');
  assert.ok(get('23'));
  change('协议','messages');
  assert.ok(get('导出 CSV').disabled);
  change('协议','chat');
  await get('导出 CSV').onclick();
  const [name,csv] = saved[0];
  assert.match(name,/^usage-\d{4}-\d{2}-\d{2}\.csv$/);
  assert.match(csv,/缓存读取,缓存写入/);
  assert.match(csv,/"alpha","a","chat"/);
  assert.doesNotMatch(csv,/secret|beta|2000-01-01/);
  assert.equal(csv.split('\r\n').length,2);
});

test('failed IPC can retry; empty and non-durable states are visible',async () => {
  let count = 0;
  const {render,get} = setup(() => {
    if (!count++) throw new Error('private');
    return {rows:[],durable:false};
  });
  await render();
  assert.ok(!get('private'));
  await get('重试').onclick();
  assert.ok(get('导出 CSV').disabled);
  assert.ok(get('无法保存本地统计，部分记录可能在重启后丢失。'));
});

test('stale refresh ignored; pagination does not truncate or inject into exports',async () => {
  let resolve;
  const rows = Array.from({length:25},(_,i) => row({model:i===24 ? '=2+2' : String(i)}));
  const {render,get,saved} = setup(() => resolve ? {rows,durable:true} : new Promise(done => { resolve = done; }));
  const pending = render();
  await render();
  resolve({rows:[],durable:true});
  await pending;
  assert.ok(!get('=2+2'));
  await get('导出 CSV').onclick();
  assert.match(saved[0][1],/"'=2\+2"/);
  get('显示更多').onclick();
  assert.ok(get('=2+2'));
});
