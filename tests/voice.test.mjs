import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const script = name => readFileSync(new URL(`../ui/${name}.js`, import.meta.url), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));
function setup() {
  const calls = [], prompts = [], events = {}, elements = {};
  const $ = id => elements[id] ??= {textContent:id, setAttribute(){}, focus(){ this.focused = true; }};
  const state = {requests:0, stopped:0, accept:true, redraws:0, thread:{draft:'已有内容'}};
  $('draft').value = state.thread.draft;
  class Recorder {
    static isTypeSupported(type) { return type === 'audio/mp4'; }
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      this.ondataavailable({data:new Blob(['mock'])});
      this.onstop();
    }
  }
  const context = {
    window:{MediaRecorder:Recorder, addEventListener:(type, fn) => events[type] = fn},
    document:{addEventListener:(type, fn) => events[type] = fn},
    navigator:{platform:'MacIntel', mediaDevices:{getUserMedia:async () => {
      state.requests++;
      return {getTracks:() => [{stop(){ state.stopped++; }}]};
    }}},
    $, Blob, btoa, setTimeout:fn => state.timeout = fn, clearTimeout(){},
    selected:{id:'test', openai:'https://example.org/v1'},
    session:() => ({wire:'openai',key:'demo-secret'}), thread:() => state.thread,
    chatControls:() => state.redraws++, toast(){},
    ask:async (...args) => { prompts.push(args); return state.accept; },
    invoke:async (cmd, data) => { calls.push([cmd, data]); return cmd === 'transcribe' ? '  你好  ' : true; }
  };
  runInNewContext(script('voice'), context);
  const api = context.window.TDVoice;
  api.init();
  const click = () => $('voice').onclick({preventDefault(){}});
  const uploads = () => calls.filter(([cmd]) => cmd === 'transcribe');
  return {api, $, click, state, calls, prompts, context, events, uploads};
}

test('no startup mic request; recording requires action and separate upload consent', async () => {
  const {state, click, uploads, prompts, $} = setup();
  assert.equal(state.requests, 0);
  state.accept = false;
  await click();
  assert.equal(state.requests, 1);
  assert.equal(uploads().length, 0);
  assert.equal(prompts.length, 0);
  await click(); await flush();
  assert.match(prompts[0][1], /example\.org\/v1\/audio\/transcriptions/);
  assert.equal(uploads().length, 0);
  assert.equal(state.stopped, 1);
  assert.equal($('draft').value, '已有内容');
});

test('confirmed transcription appends to editable draft only and never sends', async () => {
  const {state, click, calls, uploads, $} = setup();
  await click(); await click(); await flush();
  assert.deepEqual(calls.map(([cmd]) => cmd), ['island', 'transcribe']);
  const [, data] = uploads()[0];
  assert.equal(data.node, 'test');
  assert.equal(data.audio, btoa('mock'));
  assert.equal(data.mime, 'audio/mp4');
  assert.equal(state.thread.draft, '已有内容 你好');
  assert.equal($('draft').value, state.thread.draft);
  assert.equal(state.redraws, 1);
  assert.equal(state.stopped, 1);
});

test('timeout still requires consent; changing thread invalidates pending consent', async () => {
  const {state, click, uploads, prompts} = setup();
  await click(); state.timeout();
  state.thread = {draft:''};
  await flush();
  assert.equal(prompts.length, 1);
  assert.equal(uploads().length, 0);
  assert.equal(state.thread.draft, '');
});

test('timeout cannot consume a confirmation intended for another action', async () => {
  const {state, click, uploads, prompts, $} = setup();
  await click();
  $('confirm').open = true;
  state.timeout(); await flush();
  assert.equal(prompts.length + uploads().length, 0);
  assert.equal(state.stopped, 1);
});

test('a late transcription cannot populate another thread', async () => {
  const {state, click, context, $} = setup();
  let respond;
  context.invoke = () => new Promise(resolve => { respond = resolve; });
  await click(); await click(); await flush();
  state.thread = {draft:'other'};
  $('draft').value = 'other';
  respond('late response'); await flush();
  assert.equal($('draft').value, 'other');
  assert.equal(state.redraws, 0);
});

test('Escape releases mic even when permission request is pending', async () => {
  const {click, events, state, prompts, uploads} = setup();
  const pending = click();
  events.keydown({key:'Escape'});
  await pending;
  assert.equal(state.stopped, 1);
  assert.equal(prompts.length + uploads().length, 0);
});

test('unsupported recorder and denied microphone offer system input, no upload', async () => {
  const {context, click, $, uploads} = setup();
  context.navigator.mediaDevices.getUserMedia = async () => { throw Error('denied'); };
  await click();
  assert.match($('voice-note').textContent, /听写/);
  context.window.MediaRecorder = undefined;
  context.navigator.platform = 'Win32';
  await click();
  assert.match($('voice-note').textContent, /Win \+ H/);
  assert.ok($('draft').focused);
  assert.equal(uploads().length, 0);
});

test('island receives only provider ID; switching providers cancels recording', async () => {
  const {api, $, calls, context, state, click} = setup();
  await click();
  context.selected = {id:'other'};
  api.sync();
  await $('island-toggle').onclick();
  assert.equal(state.stopped, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['island', {action:'sync',node:'test'}], ['island', {action:'sync',node:'other'}],
    ['island', {action:'toggle',node:'other'}]
  ]);
});

test('island renders measurements, clears stale values offline and supports hiding', async () => {
  const elements = {}, calls = [];
  const $ = id => elements[id] ??= {};
  let refresh;
  const context = {
    document:{getElementById:$, querySelector:$}, setTimeout:fn => refresh = fn,
    window:{addEventListener(){}, __TAURI__:{core:{invoke:async (cmd, {action}) => {
      calls.push([cmd,action]);
      if (calls.length === 2) throw Error('private failure');
      return {node:'test',ttft:132.44,rate:22.35};
    }}}}
  };
  runInNewContext(script('island'), context); await flush();
  assert.equal($('node').textContent, 'test');
  assert.equal($('ttft').textContent, 132);
  assert.equal($('rate').textContent, '22.4');
  await refresh();
  assert.equal($('node').textContent, '网关离线');
  assert.equal($('rate').textContent, '—');
  await $('hide').onclick();
  assert.deepEqual(calls.at(-1), ['island','hide']);
});
