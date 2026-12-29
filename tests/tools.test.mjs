import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source = readFileSync(new URL('../ui/tools.js', import.meta.url), 'utf8');
class Element {
  constructor(tag, textContent = '') { Object.assign(this, {tag, textContent, children:[]}); }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; }
  setAttribute(name, value) { this[name] = value; }
  find(label) {
    if (this.textContent === label || this.tag === label) return this;
    return this.children.map(c => c.find(label)).find(Boolean);
  }
}
async function setup(confirm = false, installed = true) {
  const root = new Element('section'), calls = [], prompts = [], window = {};
  const selected = {id:'local', name:'Local', enabled:true, anthropic:true, openai:true};
  const el = (...args) => new Element(...args);
  runInNewContext(source, {window, document:{getElementById:() => root}, el, selected,
    providers:[selected, {...selected, enabled:false, name:'Disabled', id:'off'}],
    session:() => ({key:'must-not-cross-ipc', channels:new Map([['openai', {model:'gpt-test', ids:['gpt-test']} ]])}),
    action:(label, onclick) => Object.assign(el('button', label), {onclick}),
    copyButton:() => el('button'), toast:() => {},
    ask:(title,detail) => { prompts.push({title, detail}); return confirm; },
    invoke:async (name,args) => {
      assert.equal(name, 'tools');
      calls.push(args);
      if (args.action === 'status') return {binary:installed && args.tool, path:'mock', backup:true};
      return {path:'mock', backup:'mock.bak', changes:'preview', confirmation:'nonce'};
    }});
  window.TDTools.render();
  await new Promise(resolve => setImmediate(resolve));
  const [claude, codex] = root.children.filter(c => c.tag === 'article');
  return {claude, codex, calls, prompts};
}

test('no writes without confirmation; only installed tools can be launched', async () => {
  const {claude, calls, prompts} = await setup(false, false);
  assert.equal(claude.find('终端启动').disabled, true);
  assert.equal(claude.find('Disabled'), undefined);
  await claude.find('预览配置').onclick();
  await claude.find('恢复备份').onclick();
  assert.deepEqual(calls.map(c => c.action), ['status','status','preview','previewRestore']);
  assert.equal(prompts.length, 2);
});

test('auto route warning, confirmation binding, no session secrets and fixed launch', async () => {
  const {codex, calls, prompts} = await setup(true);
  const route = codex.find('select');
  route.value = 'auto';
  route.onchange();
  assert.ok(codex.find('http://127.0.0.1:8787/auto/v1'));
  await codex.find('预览配置').onclick();
  assert.match(prompts[0].detail, /本次路由令牌/);
  assert.deepEqual({...calls[3]}, {tool:'codex', action:'apply', node:'auto', model:'smart', confirmation:'nonce'});
  await codex.find('恢复备份').onclick();
  assert.deepEqual({...calls[6]}, {tool:'codex', action:'restore', confirmation:'nonce'});
  await codex.find('终端启动').onclick();
  assert.deepEqual({...calls.at(-1)}, {tool:'codex', action:'launch'});
  assert.doesNotMatch(JSON.stringify(calls), /must-not-cross-ipc/);
});
