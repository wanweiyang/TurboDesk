// Run with node --test webvault_test.mjs. No real browser, keychain or network access.
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('./dashboard.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const pass = 'synthetic-unlock-phrase';
const secret = 'synthetic-api-key';
const crs = 'turbodesk:v1:crs', other = 'turbodesk:v1:ohmytoken';

const builtins = [
  {id: 'crs', name: 'CRS', openai: true, anthropic: true, enabled: true, keepalive: true},
  {id: 'ohmytoken', name: 'OhMyToken', openai: true, anthropic: true, enabled: true, keepalive: true},
];
const discovery = ['/providers', '/metrics'];

// Minimal DOM for the inline script, including rendering the dynamic directories.
function element() {
  const fields = new Map();
  return {
    children: [], value: '', type: 'text',
    set innerHTML(_) { throw Error('Use textContent for untrusted data'); },
    querySelector(selector) {
      if (!fields.has(selector)) fields.set(selector, element());
      return fields.get(selector);
    },
    querySelectorAll: () => [], createElement: element,
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    setAttribute() {}, addEventListener() {}, focus() {},
  };
}
async function browser(storage = new Map(), crypto = webcrypto, providers = builtins) {
  const document = element(), events = new EventTarget(), requests = [];
  const state = {providers, metrics: {routes: {}, probes: {}}, models: {data: [{id: 'fake-model'}]}};
  for (const id of ['#provider', '#protocol']) {
    document.querySelector(id).content = {firstElementChild: {cloneNode: element}};
  }
  const env = {
    document, crypto, TextEncoder, TextDecoder, AbortController, AbortSignal, atob, btoa,
    location: {hash: '#models', origin: 'http://127.0.0.1:8787'},
    isSecureContext: true, confirm: () => true, setTimeout() {}, clearTimeout() {}, DOMException,
    addEventListener: events.addEventListener.bind(events),
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    async fetch(path, options) {
      requests.push({path, options});
      const body = path === '/providers' ? state.providers : path === '/metrics' ? state.metrics : state.models;
      return {ok: true, json: async () => body};
    },
  };
  env.window = env;
  await runInNewContext(script, env);
  const panels = () => document.querySelector('#catalog').children.map(panel => {
    const get = selector => panel.querySelector(selector);
    const field = get('input[type=text]'), password = get('input[type=password]');
    return {
      get, field, password, sections: panel.children,
      save(key, phrase) { field.value = key; password.value = phrase; return get('.save').onclick(); },
      unlock(phrase) { password.value = phrase; return get('.unlock').onclick(); },
    };
  });
  return {get panels() { return panels(); }, requests, env, state, dispatch: event => events.dispatchEvent(new Event(event))};
}

test('encrypted opt-in, fresh salt and IV, authenticated node and tamper rejection', async () => {
  const storage = new Map();
  const {panels: [a], env, requests} = await browser(storage);
  await a.save(secret, 'short');
  assert.equal(storage.size, 0);
  await a.save(secret, pass);
  const first = JSON.parse(storage.get(crs));
  await a.save(secret, pass);
  const record = storage.get(crs), second = JSON.parse(record);
  assert.equal(storage.size, 1);
  assert.ok(!record.includes(secret) && !record.includes(pass));
  assert.equal(a.password.value, '');
  assert.notEqual(first.salt, second.salt);
  assert.notEqual(first.iv, second.iv);
  assert.equal(atob(second.salt).length, 16);
  assert.equal(atob(second.iv).length, 12);
  await assert.rejects(env.unseal(other, pass, record));
  const bytes = Buffer.from(second.ciphertext, 'base64');
  bytes[0] ^= 1;
  await assert.rejects(env.unseal(crs, pass, JSON.stringify({...second, ciphertext: bytes.toString('base64')})));
  assert.deepEqual(requests.map(r => r.path), discovery);
});

test('manual unlock, refresh, clear during unlock, independent deletion and explicit model query', async () => {
  const storage = new Map(), original = await browser(storage);
  await original.panels[0].save(secret, pass);
  await original.panels[1].save('second-fake-key', 'independent-phrase');
  original.dispatch('pagehide');
  assert.ok(original.panels.every(p => p.field.value === '' && p.password.value === ''));
  const {panels: [a, b], requests, env} = await browser(storage);
  assert.equal(a.field.value, '');
  assert.equal(b.field.value, '');
  assert.equal(a.get('.unlock').hidden, false);
  await a.unlock('incorrect-phrase');
  assert.equal(a.field.value, '');
  assert.equal(a.password.value, '');
  const pending = a.unlock(pass);
  a.get('.clear').onclick();
  await pending;
  assert.equal(a.field.value, '');
  await a.unlock(pass);
  assert.equal(a.field.value, secret);
  assert.deepEqual(requests.map(r => r.path), discovery);
  assert.equal(env.document.querySelector('#app').children.length, 2);
  await a.get('.query').onclick();
  assert.deepEqual(requests.slice(2).map(r => r.path), ['/crs/v1/models', '/crs/anthropic/v1/models']);
  assert.equal(requests[2].options.headers.Authorization, `Bearer ${secret}`);
  assert.equal(requests[3].options.headers['x-api-key'], secret);
  assert.ok(!JSON.stringify(requests).includes(pass));
  assert.ok(a.sections.every(s => s.querySelector('.ids').children.length === 1));
  a.get('.delete').onclick();
  assert.equal(a.field.value, '');
  assert.deepEqual([...storage.keys()], [other]);
  await b.unlock('independent-phrase');
  assert.equal(b.field.value, 'second-fake-key');
});

test('unavailable crypto or storage never enables plaintext persistence', async () => {
  for (const [storage, crypto] of [[new Map(), null], [null, webcrypto]]) {
    const {panels: [a]} = await browser(storage, crypto);
    assert.equal(a.get('.save').disabled, true);
    assert.equal(a.get('.query').disabled, false);
    await a.save(secret, pass);
    assert.equal(storage?.size ?? 0, 0);
  }
});

const api = {...builtins[0], id: 'api-42', name: '<b>API</b>', anthropic: false, keepalive: false};
const messages = {...builtins[1], id: 'messages', name: 'Messages', openai: false};
const disabled = {...builtins[0], id: 'inactive', enabled: false};

test('discovery builds protocol-specific local URLs, cards and explicit authenticated queries', async () => {
  const storage = new Map();
  const {env, state, requests, panels} = await browser(storage, webcrypto, [api, disabled, messages]);
  const {document, location: {origin}} = env;
  assert.deepEqual(requests.map(r => r.path), discovery);
  assert.ok(requests.every(r => !r.options.headers && r.options.credentials === 'omit'));
  const [a, b] = panels;
  assert.equal(panels.length, 2);
  assert.equal(a.get('h2').textContent, api.name);
  assert.deepEqual(panels.map(p => p.sections.map(s => s.querySelector('code').textContent)),
    [[origin + '/api-42/v1'], [origin + '/messages/anthropic']]);
  const endpoints = document.querySelector('#endpoints').children;
  assert.equal(endpoints.length, 2);
  assert.equal(endpoints[0].children.length, 3);
  assert.equal(endpoints[0].children[2].children[0].textContent, origin + '/api-42/v1');
  assert.equal(endpoints[1].children[3].children[0].textContent, `ANTHROPIC_BASE_URL=${origin}/messages/anthropic claude`);
  const cards = document.querySelector('#app').children;
  assert.equal(cards.length, 3);
  assert.equal(cards[0].children[0].children[0].textContent, api.name);
  assert.equal(cards[0].children[1].textContent, 'OpenAI');
  assert.equal(cards[1].children[0].children[2].textContent, '已停用');
  assert.equal(cards[2].children[1].textContent, 'Anthropic');
  await a.save(secret, pass);
  assert.deepEqual([...storage.keys()], ['turbodesk:v1:api-42']);
  a.get('.toggle').onclick();
  assert.equal(a.field.type, 'password');
  b.field.value = 'unrelated-test-key';
  state.models = {data: [{id: '<tag>'}]};
  await a.get('.query').onclick();
  assert.equal(a.sections[0].querySelector('.ids').children[0].children[0].textContent, '<tag>');
  state.models = {data: [], has_more: true, last_id: b.field.value};
  await b.get('.query').onclick();
  assert.deepEqual(requests.map(r => r.path), [...discovery, '/api-42/v1/models', '/messages/anthropic/v1/models']);
  const [openai, anthropic] = requests.slice(2).map(r => r.options);
  assert.deepEqual({...openai.headers}, {Authorization: `Bearer ${secret}`});
  assert.deepEqual({...anthropic.headers}, {'x-api-key': b.field.value, 'anthropic-version': '2023-06-01'});
  assert.ok(requests.every(r => r.options.mode === 'same-origin' && r.options.redirect === 'error'));
  assert.ok(!JSON.stringify(requests).includes(pass));
});

test('refresh preserves unchanged fields by id, clears changed nodes and cancels outstanding work', async () => {
  const storage = new Map();
  const app = await browser(storage, webcrypto, [api, messages]);
  const {state, env, requests, panels: [a, b]} = app;
  a.field.value = secret;
  b.field.value = 'other-test-key';
  state.providers = [messages, {...api, keepalive: true}];
  state.metrics.routes[api.id] = {requests: 15};
  await env.load();
  assert.equal(app.panels[0].field, b.field);
  assert.equal(app.panels[1].field, a.field);
  assert.equal(app.panels[1].field.value, secret);
  assert.equal(env.document.querySelector('#app').children[1].children[2].children[1].textContent, 15);
  const saving = a.save(secret, pass);
  let finish;
  state.models = new Promise(resolve => { finish = resolve; });
  const querying = b.get('.query').onclick();
  const signal = requests.at(-1).options.signal;
  state.providers = [{...api, enabled: false}, {...messages, openai: true}, ...builtins];
  await env.load();
  assert.equal(signal.aborted, true);
  finish({data: [], has_more: true, last_id: 'next'});
  await Promise.all([saving, querying]);
  assert.equal(storage.size, 0);
  assert.equal(a.field.value, '');
  assert.equal(b.field.value, '');
  assert.equal(app.panels.length, 3);
  assert.ok(app.panels.every(p => p.field.value === ''));
  assert.equal(app.panels[0].sections.length, 2);
  await b.get('.query').onclick();
  assert.deepEqual(requests.map(r => r.path), [...discovery, ...discovery, '/messages/anthropic/v1/models', ...discovery]);
});

test('invalid or ambiguous discovery fails closed and recovers on the next poll', async () => {
  const app = await browser(new Map(), webcrypto, [api]);
  const original = app.panels[0];
  original.field.value = secret;
  const {env, state} = app;
  for (const invalid of [[api, api], [{...api, id: '../bad'}], [{...api, id: 'a'.repeat(41)}], [{...api, enabled: 'false'}], null]) {
    state.providers = invalid;
    await env.load();
    assert.equal(app.panels.length, 0);
    assert.equal(env.document.querySelector('#endpoints').children.length, 0);
    assert.equal(env.document.querySelector('#status').className, 'error');
  }
  state.providers = [api];
  await env.load();
  assert.equal(original.field.value, '');
  assert.equal(app.panels[0].field.value, '');
  assert.equal(env.document.querySelector('#anthropic-help').hidden, true);
  assert.equal(env.document.querySelector('#openai-help').hidden, false);
});
