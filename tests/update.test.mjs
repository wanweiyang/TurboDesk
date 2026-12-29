import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../ui/update.js', import.meta.url), 'utf8');
async function setup({configured = true, auto = false, fail = ''} = {}) {
  const calls = [], notices = [], timers = new Set(), nodes = [];
  const state = {approved:false, pref:auto ? '1' : null};
  const el = (tag, textContent) => {
    const node = {tag, textContent, setAttribute(){}, append(){}, replaceChildren(){}};
    nodes.push(node);
    return node;
  };
  const window = {};
  runInNewContext(script, {
    window, document:{getElementById:() => el('article')}, el,
    action:(text, onclick) => Object.assign(el('button',text), {onclick}),
    ask:async () => state.approved, toast:message => notices.push(message),
    localStorage:{getItem:() => state.pref, setItem:(_,v) => { state.pref = v; }},
    setInterval:(cb,ms) => { assert.equal(ms,86400000); timers.add(cb); return cb; },
    clearInterval:id => timers.delete(id),
    invoke:async (name, args) => {
      calls.push([name,args]);
      if (name === fail) throw '签名验证失败';
      if (name === 'update_status') return {current:'1.3.0', configured, reason:'未配置更新源'};
      if (name === 'update_check') return {available:true,version:'1.4.0',size:1048576,sha256:'a'.repeat(64),url:'https://untrusted.invalid'};
    }
  });
  await window.TDUpdate.init();
  const [manual, install, releases] = nodes.filter(n => n.tag === 'button');
  return {calls, notices, timers, state, manual, install, releases, auto:nodes.find(n=>n.tag==='input'), status:nodes.find(n=>n.tag==='small')};
}

test('unconfigured builds never poll even with previous opt-in; fallback accepts no URL', async () => {
  const u = await setup({configured:false,auto:true});
  assert.ok(u.manual.disabled && u.auto.disabled && u.install.hidden);
  assert.match(u.status.textContent,/未配置/);
  assert.equal(u.timers.size,0);
  await u.releases.onclick();
  assert.deepEqual(u.calls,[['update_status',undefined],['update_releases',undefined]]);
});

test('automatic checks are opt-in, persisted and reversible, never installing', async () => {
  const u = await setup();
  assert.equal(u.calls.length,1);
  u.auto.checked = true;
  await u.auto.onchange();
  assert.equal(u.state.pref,'1');
  await [...u.timers][0]();
  assert.deepEqual(u.calls.map(([n])=>n),['update_status','update_check','update_check']);
  assert.ok(!u.install.hidden);
  u.auto.checked = false;
  await u.auto.onchange();
  assert.equal(u.state.pref,'0');
  assert.equal(u.timers.size,0);
  assert.equal((await setup({auto:true})).notices.length,1);
});

test('manual upgrade requires confirmation and pins only checked version and digest', async () => {
  const u = await setup();
  await u.manual.onclick();
  await u.install.onclick();
  assert.equal(u.calls.length,2);
  u.state.approved = true;
  await Promise.all([u.install.onclick(),u.install.onclick()]);
  assert.equal(u.calls.length,3);
  assert.equal(u.calls[2][0],'update_install');
  assert.deepEqual({...u.calls[2][1]},{version:'1.4.0',sha256:'a'.repeat(64)});
  assert.ok(u.install.hidden);
});

test('failed verification prevents handoff and requires recheck', async () => {
  for (const fail of ['update_check','update_install']) {
    const u = await setup({fail});
    u.state.approved = true;
    await u.manual.onclick();
    if (!u.install.hidden) await u.install.onclick();
    assert.equal(u.calls.at(-1)[0],fail);
    assert.ok(u.install.hidden && !u.manual.disabled);
    assert.match(u.status.textContent,/签名验证失败/);
  }
});

test('release helper produces deterministic bytes and refuses fake signatures', () => {
  const dir = mkdtempSync(join(tmpdir(),'td-release-'));
  const script = fileURLToPath(new URL('../scripts/release/manifest.mjs',import.meta.url));
  const pkg = join(dir,'TurboDesk-1.4.0-macos-aarch64.dmg');
  const sig = join(dir,'mock.sig');
  const run = (...args) => spawnSync(process.execPath,[script,...args],{encoding:'utf8',env:{TURBODESK_UPDATE_PUBLIC_KEY:Buffer.alloc(32).toString('base64')}});
  try {
    writeFileSync(pkg,'abc');
    writeFileSync(sig,Buffer.alloc(64));
    const result = run(pkg);
    assert.equal(result.status,0,result.stderr);
    assert.equal(result.stdout,JSON.stringify({product:'TurboDesk',target:'macos-aarch64',version:'1.4.0',size:3,sha256:'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'}));
    const bad = run(pkg,sig);
    assert.notEqual(bad.status,0);
    assert.equal(bad.stdout,'');
    assert.match(bad.stderr,/Invalid signature/);
    assert.match(run(pkg.replace('.dmg','.exe')).stderr,/Wrong installer extension/);
  } finally {
    unlinkSync(pkg);
    unlinkSync(sig);
    rmdirSync(dir);
  }
});
