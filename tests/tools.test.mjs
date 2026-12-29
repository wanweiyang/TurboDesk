import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source = readFileSync(new URL('../ui/tools.js', import.meta.url), 'utf8');
class Element {
  constructor(tag, textContent = '', className = '') { Object.assign(this, {tag, textContent, className, children:[]}); }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; }
  setAttribute(name, value) { this[name] = value; }
  all() { return [this,...this.children.flatMap(c => c.all())]; }
  find(label) { return this.all().find(e => e.textContent === label || e['aria-label'] === label); }
  click() { assert.ok(!this.disabled, `disabled: ${this.textContent}`); return this.onclick(); }
  change(value) { this[this.type === 'checkbox' ? 'checked' : 'value'] = value; return this.onchange(); }
}
const tick = () => new Promise(resolve => setImmediate(resolve));
async function setup({confirm = false, installed = ['claude','codex','deepseek-harness'], store = new Map(), failure, empty} = {}) {
  const root = new Element('section'), calls = [], prompts = [], notices = [], quick = [], window = {};
  const selected = empty ? undefined : {id:'local', name:'Local', enabled:true, anthropic:true, openai:true};
  const providers = empty ? [] : [selected, {...selected, enabled:false, name:'Disabled', id:'off'}];
  const el = (...args) => new Element(...args);
  window.openProviderForTool = (wire, save) => quick.push({wire,save});
  runInNewContext(source, {window, document:{getElementById:() => root}, el, selected, providers,
    localStorage:{getItem:id => store.get(id) ?? null, setItem:(id,value) => store.set(id,value)},
    session:() => ({key:'must-not-cross-ipc', channels:new Map([
      ['openai', {model:'gpt-test', ids:['gpt-test','gpt-next']}],['anthropic',{model:'sonnet', ids:['sonnet','opus']}]
    ])}),
    action:(label, onclick, cls) => Object.assign(el('button', label, cls), {onclick}),
    copyButton:() => el('button'), toast:text => notices.push(text),
    ask:(title,detail) => { prompts.push({title, detail}); return confirm; },
    invoke:async (name,args) => {
      assert.equal(name, 'tools');
      calls.push(structuredClone(args));
      if (args.tool === failure) throw '检测不可用';
      if (args.action === 'status') return {binary:installed.includes(args.tool) ? `/bin/${args.tool}` : null,
        path:['claude','codex'].includes(args.tool) ? 'mock' : null, backup:true};
      return {path:'mock', backup:'mock.bak', changes:'原生差异', confirmation:'nonce'};
    }});
  window.TDTools.render();
  await tick();
  const tiles = () => root.all().filter(e => e.className === 'td-tile');
  const tile = name => tiles().find(e => e.find(name));
  const find = name => root.find(name);
  const click = name => find(name).click();
  const actions = () => calls.filter(c => c.action !== 'status');
  return {window, calls, actions, prompts, notices, quick, tile, tiles, find, click, providers, store};
}

test('real detector IDs, installed filter, search, pin and failure state are independent', async () => {
  const {calls, tiles, tile, click, find, store} = await setup({failure:'chatgpt'});
  assert.deepEqual(calls.map(c => c.tool), ['claude-desktop','chatgpt','gemini','deepseek-harness','grok-build','hermes','mimo','opencode-desktop','qoder','workbuddy','workbuddy-ai','grok-bot','claude','grok','mimo-cli','openclaw','opencode','pi','qwen','codex']);
  assert.ok(calls.every(c => c.action === 'status'));
  assert.equal(tiles().length,20);
  assert.ok(tile('Claude Code') && tile('Codex CLI'));
  tile('ChatGPT').click();
  assert.ok(find('检测不可用'));
  assert.equal(find('启动应用').disabled,true);
  click('已安装');
  assert.equal(tiles().length,3);
  const search = find('搜索应用');
  search.value = 'cOdEx'; search.oninput();
  assert.equal(tiles().length,1);
  click('自定义'); tile('Codex CLI').click(); click('完成排序');
  const next = await setup({store});
  assert.ok(next.tiles()[0].find('Codex CLI'));
});

test('no writes without confirmation; only installed tools can be launched', async () => {
  const {find, click, actions, prompts} = await setup({installed:[]});
  assert.equal(find('终端启动').disabled, true);
  assert.equal(find('Disabled'), undefined);
  await click('预览配置');
  await click('恢复备份');
  assert.deepEqual(actions().map(c => c.action), ['preview','previewRestore']);
  assert.equal(prompts.length, 2);
  assert.match(prompts[0].detail,/原生差异/);
});

test('auto route warning, exact confirmation binding, no session secrets and fixed launch', async () => {
  const {tile,find,click,actions,calls,prompts,store} = await setup({confirm:true});
  tile('Codex CLI').click();
  find('Codex CLI 路由').change('auto');
  find('1M 上下文').change(true);
  find('Web Search').change(true);
  assert.ok(find('http://127.0.0.1:8787/auto/v1'));
  await click('预览配置');
  assert.match(prompts[0].detail, /本次路由令牌/);
  const args = {tool:'codex', node:'auto', model:'smart', capabilities:['context1m','webSearch']};
  assert.deepEqual(actions()[0], {...args, action:'preview'});
  assert.deepEqual(actions()[1], {...args, action:'apply', confirmation:'nonce'});
  await click('恢复备份');
  assert.deepEqual(actions()[3], {tool:'codex', action:'restore', confirmation:'nonce'});
  await click('终端启动');
  assert.deepEqual(actions().at(-1), {tool:'codex', action:'launch'});
  assert.match(prompts.at(-1).detail,/1M 上下文 · Web Search/);
  assert.doesNotMatch(JSON.stringify([calls,...store.values()]), /must-not-cross-ipc/);
});

test('per-app capability persistence; manual tools never send preferences or write settings', async () => {
  const {tile,find,click,actions,prompts,store} = await setup();
  tile('DeepSeek Harness').click();
  find('Image').change(true);
  click('gpt-next');
  assert.equal(find('预览配置'),undefined);
  assert.equal(find('恢复备份'),undefined);
  await tile('DeepSeek Harness').ondblclick();
  assert.match(prompts[0].detail,/gpt-next.*\n.*\n.*Image/);
  assert.match(prompts[0].detail,/手动配置/);
  assert.deepEqual(actions(),[]);
  find('启动前预览').change(false);
  await click('启动应用');
  assert.deepEqual(actions(),[{tool:'deepseek-harness',action:'launch'}]);
  for (const label of ['技能','MCP','记忆']) {
    click(label);
    assert.ok(find(`${label} · 使用指南`));
    assert.equal(find('Image').className,'td-summary');
  }
  const next = await setup({store});
  assert.equal(next.find('Image').checked,false);
  next.tile('DeepSeek Harness').click();
  assert.equal(next.find('Image').checked,true);
  assert.equal(next.find('Web Search').checked,false);
});

test('manual model edits survive re-render but do not enter local storage', async () => {
  const {window,store,find,click,actions,tile} = await setup();
  const field = find('Claude Code 模型 ID');
  field.value = 'custom-model';
  field.oninput();
  find('1M 上下文').change(true);
  tile('MiMo CLI').click();
  assert.ok(find('请从官方渠道安装 MiMo CLI，将 mimo 加入 PATH 后重新检测。'));
  tile('Claude Code').click();
  window.TDTools.render();
  await tick();
  assert.equal(find('Claude Code 模型 ID').value,'custom-model');
  await click('预览配置');
  assert.deepEqual(actions(),[{tool:'claude',action:'preview',node:'local',model:'custom-model',capabilities:['context1m']}]);
  assert.doesNotMatch(JSON.stringify([...store.values()]),/custom-model|must-not-cross-ipc/);
});

test('quick add binds only the saved compatible provider and model, surviving navigation', async () => {
  const {quick,providers,click,find,window,actions,tile} = await setup({empty:true});
  assert.equal(find('预览配置').disabled,true);
  click('快速添加模型');
  assert.equal(quick[0].wire,'anthropic');
  providers.push({id:'added',name:'Added',enabled:true,anthropic:true});
  quick[0].save({node:'added',model:'opus',wire:'anthropic'});
  window.TDTools.render();
  await tick();
  assert.equal(find('Claude Code 模型 ID').value,'opus');
  assert.equal(find('Claude Code 路由').value,'added');
  find('Image').change(true);
  await click('预览配置');
  assert.deepEqual(actions(),[{tool:'claude',action:'preview',node:'added',model:'opus',capabilities:['image']}]);
  tile('Codex CLI').click();
  assert.equal(find('预览配置').disabled,true);
  providers[0].enabled = false;
  tile('Claude Code').click();
  assert.equal(find('预览配置').disabled,true);
});
