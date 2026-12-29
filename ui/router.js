'use strict';
(() => {
  const storage = 'turbodesk:router:v1';
  const protocols = {openai:'OpenAI', anthropic:'Anthropic'};
  const ipc = change => invoke('router', {change});
  let alias = 'smart', fallback = false, candidates = [];
  let token = '', active = false, busy = false, generation = 0, timer, renewing = false, activation;
  try {
    const saved = JSON.parse(localStorage.getItem(storage));
    if (typeof saved?.alias === 'string' && Array.isArray(saved.candidates)) {
      alias = saved.alias;
      fallback = saved.fallback === true;
      candidates = saved.candidates.slice(0,32).filter(c => c && typeof c.provider === 'string' &&
        Object.hasOwn(protocols,c.wire) && typeof c.model === 'string').map(({provider,wire,model}) => ({provider,wire,model}));
    }
  } catch { /* A damaged draft never activates routing. */ }

  function save() {
    // Never serialize the activated plan or a session object.
    try { localStorage.setItem(storage,JSON.stringify({alias,fallback,candidates})); }
    catch { toast('无法保存路由草稿，本次会话仍可使用。'); }
  }
  function redraw() { save(); render(); }
  function providerFor(c) { return providers.find(p => p.id === c.provider && p.enabled && p[c.wire]); }
  function unlocked(c) {
    const p = providerFor(c);
    return p && session(p).key;
  }
  function generate() {
    token = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2,'0')).join('');
    render();
  }
  async function stop() {
    const revoke = active || busy;
    const id = ++generation;
    clearInterval(timer);
    active = false;
    token = '';
    busy = revoke;
    render();
    if (!revoke) return;
    try {
      // A lock during activation must revoke after the enable command finishes.
      await activation?.catch(()=>{});
      await ipc({enabled:false});
    }
    catch { toast('未确认停用，租约将在 90 秒内到期。'); }
    finally { if (id === generation) { busy = false; render(); } }
  }
  async function renew() {
    if (!active || renewing) return;
    if (!candidates.every(unlocked)) return stop();
    const id = generation;
    renewing = true;
    try {
      if (!(await ipc({renew:token})).enabled) throw new Error();
    } catch {
      if (id === generation) { await stop(); toast('路由续期失败，请检查网关后重新启用。'); }
    } finally { renewing = false; }
  }
  async function enable() {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/.test(alias)) return toast('别名以字母或数字开头，只能包含字母、数字、点、冒号、下划线和短横线。');
    if (!candidates.length || candidates.some(c => !/^[!-~]{1,256}$/.test(c.model))) return toast('请填写每个候选的模型 ID。');
    if (new Set(candidates.map(c => JSON.stringify(c))).size !== candidates.length) return toast('请移除重复候选。');
    if (!candidates.every(unlocked)) return toast('请先在接入中心为每个候选服务商填写或解锁密钥。');
    const id = ++generation;
    if (!await ask('启用本机路由？', '持有本机令牌的程序可使用已选服务商的额度。' + (fallback ? '限流时，相同请求可能会发送给下一候选。' : '每种协议只会使用首个匹配的候选。')) || id !== generation) return;
    if (!token) generate();
    busy = true;
    render();
    try {
      activation = ipc({enabled:true,alias,token,fallback,candidates:candidates.map(c => ({...c,base:providerFor(c)[c.wire],key:unlocked(c)}))});
      const result = await activation;
      if (id !== generation) return;
      if (!result.enabled) throw new Error();
      active = true;
      timer = setInterval(renew,30000);
    } catch {
      if (id === generation) { await stop(); toast('启用失败，请检查网关、服务商和候选配置。'); }
    } finally {
      activation = undefined;
      if (id === generation) { busy = false; render(); }
    }
  }
  function row(...children) {
    const box = el('div','','row wrap');
    box.append(...children);
    return box;
  }
  function editButton(label,fn,disabled=false) {
    const button = action(label,fn);
    button.disabled = busy || active || disabled;
    return button;
  }
  function candidateRow(c,i,options) {
    const p = providerFor(c);
    const select = el('select');
    select.setAttribute('aria-label',`候选 ${i+1} 服务商与协议`);
    if (!p) {
      const missing = el('option',`${c.provider} · 不可用`);
      missing.disabled = missing.selected = true;
      select.append(missing);
    }
    for (const entry of options) {
      const item = el('option',`${entry.name} · ${protocols[entry.wire]}`);
      item.value = `${entry.provider}/${entry.wire}`;
      item.selected = c.provider === entry.provider && c.wire === entry.wire;
      select.append(item);
    }
    select.onchange = () => {
      [c.provider,c.wire] = select.value.split('/');
      c.model = session(providerFor(c)).channels.get(c.wire)?.model || '';
      redraw();
    };
    const input = el('input');
    input.placeholder = '实际模型 ID';
    input.setAttribute('aria-label',`候选 ${i+1} 模型 ID`);
    input.value = c.model;
    input.maxLength = 256;
    input.oninput = () => { c.model = input.value.trim(); save(); };
    input.disabled = select.disabled = busy || active;
    const models = el('datalist');
    models.id = `router-model-${i}`;
    input.setAttribute('list',models.id);
    if (p) for (const id of session(p).channels.get(c.wire)?.ids || []) {
      const option = el('option'); option.value = id; models.append(option);
    }
    function move(j) { [candidates[i],candidates[j]] = [candidates[j],candidates[i]]; redraw(); }
    return row(el('strong',String(i+1)),select,input,models,el('small',unlocked(c)?'已填':'未解锁'),
      editButton('上移',()=>move(i-1),i===0),editButton('下移',()=>move(i+1),i===candidates.length-1),
      editButton('移除',()=>{ candidates.splice(i,1); redraw(); }));
  }
  function render() {
    const panel = document.getElementById('router');
    const options = providers.filter(p=>p.enabled).flatMap(p=>Object.keys(protocols).filter(w=>p[w]).map(w=>({provider:p.id,name:p.name,wire:w})));
    const plan = el('div','','card'), access = el('div','','card');
    const name = el('input');
    name.value = alias;
    name.maxLength = 96;
    name.setAttribute('aria-label','模型别名');
    name.oninput = () => { alias = name.value.trim(); save(); };
    const toggle = el('input');
    toggle.type = 'checkbox';
    toggle.checked = fallback;
    toggle.onchange = () => { fallback = toggle.checked; save(); };
    toggle.disabled = name.disabled = active || busy;
    const label = el('label','','row');
    label.append(toggle,el('span','允许限流时切换候选'));
    const add = editButton('添加候选',()=>{
      const {provider,wire} = options.find(o=>!candidates.some(c=>c.provider===o.provider && c.wire===o.wire)) || options[0];
      candidates.push({provider,wire,model:session(providerFor({provider,wire})).channels.get(wire)?.model || ''});
      redraw();
    },!options.length || candidates.length>=32);
    plan.append(row(el('h2','路由优先级'),el('span',busy?'处理中':active?'已启用':'未启用','tag'),el('span','','push'),add),
      row(el('span','模型别名'),name,label),el('small','从上到下选择首个协议匹配的候选，不转换协议。仅在收到 HTTP 429 且尚未输出时按开关切换，限流候选冷却 30 秒。断流、超时及其他错误不重试。'));
    if (!candidates.length) plan.append(el('small',options.length?'添加候选后，填写实际模型 ID，或从已查询的目录选择。':'请先启用至少一个服务商。'));
    candidates.forEach((c,i)=>plan.append(candidateRow(c,i,options)));
    const power = action(active?'停用路由':'启用路由',active?stop:enable,active?'danger':'primary');
    power.disabled = busy || (!active && !candidates.length);
    const buttons = row(el('h2','本机接入'),el('span','','push'),editButton(token?'重新生成':'生成本机令牌',generate));
    if (token) buttons.append(copyButton(token,'复制令牌'));
    buttons.append(power);
    access.append(buttons,el('small','客户端使用模型别名和本机令牌，不使用服务商密钥。只保存路由草稿；停用后令牌作废。桌面端每 30 秒续期，停止续期后最多 90 秒失效。'));
    for (const [title,path] of [['OpenAI','v1'],['Anthropic','anthropic']]) {
      const url = 'http://127.0.0.1:8787/auto/'+path;
      access.append(row(el('strong',title),el('code',url),copyButton(url,'复制地址')));
    }
    panel.replaceChildren(plan,access);
  }
  window.TDRouter = {render,stop,launchToken:(model,wire)=>active && model===alias && candidates.some(c=>c.wire===wire) ? token : ''};
})();
