'use strict';

// All I/O other than the local encrypted vault goes through the native shell.
const {invoke, Channel} = window.__TAURI__.core;
const $ = id => document.getElementById(id);
const mac = /Mac/.test(navigator.platform);
const pages = ['chat','history','board','router','proxy','tools','usage','monitor','studio','options'];
const centers = {connect:['board','proxy'], data:['monitor','usage']};
const lastTab = {connect:'board', data:'monitor'};
const centerOf = name => Object.keys(centers).find(id=>centers[id].includes(name));
const wires = ['openai','anthropic'];
const presets = [
  {name:''},
  {name:'DeepSeek', openai:'https://api.deepseek.com', anthropic:'https://api.deepseek.com/anthropic'},
  {name:'OpenAI', openai:'https://api.openai.com/v1'},
  {name:'Anthropic', anthropic:'https://api.anthropic.com'},
  {name:'Gemini', openai:'https://generativelanguage.googleapis.com/v1beta/openai'},
  {name:'OpenRouter', openai:'https://openrouter.ai/api/v1'},
  {name:'通义千问', openai:'https://dashscope.aliyuncs.com/compatible-mode/v1'},
  {name:'Moonshot', openai:'https://api.moonshot.cn/v1'},
  {name:'CRS', openai:'https://crs.0w0ai.com/v1', anthropic:'https://crs.0w0ai.com'},
  {name:'OhMyToken', openai:'https://api.ohmytoken.com/v1', anthropic:'https://api.ohmytoken.com'}
];
let providers = [], selected, version, page = 'chat';
let pendingChat, editing, syncing = false, vaultBusy = false, lifetime = 0;
const sessions = new Map();
function rememberModel(p,wire,model) {
  if (/^(sk-|bearer\s)|^[a-f0-9]{64}$/i.test(model) || [...sessions.values()].some(s=>s.key&&model.includes(s.key))) return false;
  try {
    localStorage.setItem(`td:model:${p.id}:${wire}`,model);
    localStorage.setItem(`td:wire:${p.id}`,wire);
    localStorage.setItem('td:last-provider',p.id);
    return true;
  } catch {return false;}
}
function session(p = selected) {
  if (!sessions.has(p.id)) {
    let wire=p.openai?'openai':'anthropic';
    try {
      const saved=localStorage.getItem(`td:wire:${p.id}`);
      if(wires.includes(saved)&&p[saved])wire=saved;
    } catch {}
    sessions.set(p.id, {key:'',wire,channels:new Map()});
  }
  return sessions.get(p.id);
}
function channel() {
  const {channels,wire} = session();
  if (!channels.has(wire)) {
    let model='';
    try { model=localStorage.getItem(`td:model:${selected.id}:${wire}`)||''; } catch {}
    channels.set(wire, {model, manual:model, search:'', limit:60, threads:new Map()});
  }
  return channels.get(wire);
}
function thread() {
  const {threads,model} = channel();
  if (!threads.has(model)) threads.set(model, {messages:[], draft:'', note:''});
  return threads.get(model);
}
function el(tag, text = '', cls = '') {
  const item = document.createElement(tag);
  item.className = cls;
  item.textContent = text;
  return item;
}
function action(label, run, cls = '') {
  const button = el('button', label, cls);
  button.onclick = run;
  return button;
}
let toastTimer;
function toast(message) {
  clearTimeout(toastTimer);
  const host = $('connection').open ? $('connection') : document.body;
  if(host && $('toast').parentNode!==host) host.append($('toast'));
  $('toast').textContent = message;
  $('toast').hidden = false;
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3200);
}
function ask(title, detail) {
  const dialog = $('confirm');
  $('question').textContent = title;
  $('detail').textContent = detail;
  return new Promise(resolve => {
    dialog.returnValue = '';
    dialog.onclose = () => resolve(dialog.returnValue === 'yes');
    $('yes').onclick = () => dialog.close('yes');
    $('no').onclick = () => dialog.close();
    dialog.showModal();
  });
}
function copyButton(text, label = '复制') {
  return action(label, async () => {
    try { await invoke('copy', {text}); toast('已复制到剪贴板'); }
    catch { toast('无法访问剪贴板，请手动复制。'); }
  }, 'plain');
}
function blocked() { return !!pendingChat || syncing || vaultBusy || !!window.TDStudio?.busy(); }
function renderRail() {
  $('nodes').replaceChildren(...providers.map(p => {
    const btn = action('', () => {
      if (blocked()) return;
      selected = p;
      navigate(!p.enabled || ['monitor','usage','options'].includes(page) ? 'board' : page);
    });
    btn.append(el('span', p.name));
    if (!p.enabled) btn.append(el('small','已停用','push'));
    else if (sessions.get(p.id)?.key) btn.append(el('small','已填','push'));
    btn.title = `${p.name} · ${p.id}`;
    btn.setAttribute('aria-pressed', String(p.id === selected?.id));
    btn.disabled = blocked();
    return btn;
  }));
  $('add').disabled = blocked() || version == null || providers.length >= 32;
  $('first-add').disabled = $('add').disabled;
  $('lock-all').disabled = blocked();
  $('retry').disabled = blocked();
  if (!selected) return;
  $('current').textContent = selected.name;
  $('current').title = selected.id;
  for (const wire of wires) {
    const btn = $('wire-' + wire);
    btn.hidden = !selected[wire];
    btn.disabled = blocked();
    btn.setAttribute('aria-pressed', String(session().wire === wire));
  }
}
let pickerOrigin;
function closeConnection() {
  if (!$('connection').open) return;
  if (pickerOrigin && providers.includes(pickerOrigin.provider)) {
    selected=pickerOrigin.provider;
    session().wire=pickerOrigin.wire;
  }
  pickerOrigin=null;
  flushKeyWrites();
  $('connection').close();
  $('key').value = $('pass').value = $('search').value = '';
  $('catalog').replaceChildren();
  $('credentials').hidden = $('picker').hidden = true;
}
function showConnection(pick=false) {
  if (!$('connection').open || !pick) {
    $('model-scope').value='current';starsOnly=false;
    $('vault-options').open=false;$('client-options').open=false;
  }
  if (!selected) return navigate('board');
  if (!$('connection').open && pick && (page==='studio'||page==='chat')) {
    pickerOrigin={provider:selected,wire:session().wire};
  }
  if (pendingSave && pendingSave.provider!==selected) flushKeyWrites();
  pick = pick && selected.enabled;
  $('connection-switch').hidden=false;
  $('connection-wires').hidden=wires.filter(w=>selected[w]).length<2;
  $('credentials').hidden = pick;
  $('picker').hidden = !pick;
  $('connection-title').textContent = pick ? `${selected.name} · 选择模型` : '接入设置';
  $('connection-switch').textContent = pick ? '配置密钥' : '选择模型';
  $('connection-switch').disabled = blocked() || !selected.enabled;
  $('connection-switch').onclick = () => showConnection(!pick);
  $('connection-wires').replaceChildren(...wires.filter(w=>selected[w]).map(w=>{
    const btn=action(w==='openai'?'OpenAI':'Anthropic',()=>{
      if(blocked())return;
      session().wire=w;renderRail();showConnection(pick);
    });
    btn.setAttribute('aria-pressed',String(w===session().wire));
    return btn;
  }));
  if (pick) {
    $('key').value = $('pass').value = '';
    // Filters belong to this picker visit, not the provider's chat session.
    if (!$('connection').open) {
      for (const c of session().channels.values()) {
        c.search='';c.limit=60;
      }
    }
    renderModels();
  } else {
    $('catalog').replaceChildren();
    renderAccess();
  }
  if (!$('connection').open) $('connection').showModal();
  if(pick) $('search').focus();
  $('connection').scrollTop=0;
}
$('connection-close').onclick=()=>navigate(page);
$('connection').oncancel=e=>{e.preventDefault();if(!vaultBusy)navigate(page);};
function navigate(next) {
  if(window.TDStudio?.busy()){toast('请先停止助手回答');return;}
  closeConnection();
  page = next;
  const empty = !selected && ['proxy','monitor'].includes(page);
  $('empty').hidden = !empty;
  // Hidden panels should not retain credentials, deleted conversations or
  // event handlers for a different provider. Restore only the active session.
  if (empty || page !== 'chat') {
    $('draft').value = '';
    $('messages').replaceChildren();
    if (pendingChat) pendingChat.body = null;
  }
  const center = centerOf(page);
  if (center === 'data') lastTab.data = page;
  for (const id of Object.keys(centers)) {
    $('tabs-'+id).hidden = center !== id;
    $('nav-'+id).setAttribute('aria-current',center===id?'page':'false');
  }
  for (const name of pages) {
    $(name).hidden = empty || name !== page;
    const button=$('nav-'+name);
    if(centerOf(name)) {
      button.setAttribute('aria-selected',String(name===page));
      button.tabIndex=name===page?0:-1;
    } else button.setAttribute('aria-current',name===page?'page':'false');
  }
  $('title').textContent = page==='chat'?'工作台':$('nav-' + (center || page)).textContent;
  $('route').hidden = !selected || page !== 'chat';
  $('probe').hidden = empty || page !== 'monitor';
  $('inactive').hidden = $('route').hidden || selected.enabled;
  renderRail();
  window.TDVoice?.sync();
  if(page==='board') renderBoard();
  else $('board-grid').replaceChildren();
  if(page==='history')window.TDHistory?.render();
  if(page==='tools')window.TDTools?.render();
  if(page==='router')window.TDRouter?.render();
  if(page==='usage')window.TDUsage?.render();
  if(page==='studio')window.TDStudio?.render();
  if (!selected) {
    $('endpoints').replaceChildren(); $('metrics').replaceChildren(); $('proxy-list').replaceChildren();
    if(page==='chat')renderChat();
    return;
  }
  if (page === 'chat') renderChat();
  if (page === 'proxy') renderProxy();
  if (page === 'monitor') renderMetrics();
}
for (const name of pages) $('nav-' + name).onclick = () => navigate(name);
$('home').onclick=()=>navigate('chat');
$('nav-chat').onclick=async()=>{
  if(pendingChat){navigate('chat');return;}
  if(blocked())return;
  if(selected){
    const t=thread();
    if((t.messages.length||t.draft)&&!await ask('开始新对话？','将清空当前模型的临时对话和草稿，已保存的历史不变。'))return;
    window.TDVoice?.cancel();channel().threads.delete(channel().model);
  }
  navigate('chat');$('draft').focus();
};
window.addEventListener('keydown',e=>{
  if((e.metaKey||e.ctrlKey)&&e.key?.toLowerCase()==='n'&&!e.isComposing&&!document.querySelector('dialog[open]')){e.preventDefault();$('nav-chat').click();}
});
for(const [id,tabs] of Object.entries(centers)) {
  $('nav-'+id).onclick=()=>navigate(lastTab[id]);
  for(const [i,name] of tabs.entries()) $('nav-'+name).onkeydown=e=>{
    const target={ArrowLeft:(i+tabs.length-1)%tabs.length,ArrowRight:(i+1)%tabs.length,Home:0,End:tabs.length-1}[e.key];
    if(target===undefined)return;
    e.preventDefault();navigate(tabs[target]);$('nav-'+tabs[target]).focus();
  };
}
for (const wire of wires) $('wire-' + wire).onclick = () => {
  if (blocked() || !selected[wire]) return;
  session().wire = wire;
  navigate(page);
};
$('to-proxy').onclick = $('gateway').onclick = () => navigate('proxy');
$('current').onclick = () => showConnection();
$('enable').onclick = () => { if (!blocked()) editProvider(selected); };

// Provider addresses cannot be edited in place. Never reuse a session when
// an externally updated configuration changes the identity behind a route.
function validateBases({openai,anthropic}) {
  const addresses = [openai,anthropic].filter(Boolean);
  if (!addresses.length) return false;
  const hosts = new Set();
  for (const address of addresses) {
    const match = /^https:\/\/((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]+))(\/[\w.~/-]*)?$/i.exec(address);
    if (!match || /\.(local|localhost)$/i.test(match[1]) || /\/\/|\/\.{1,2}(?:\/|$)/.test(match[2] || '')) return false;
    hosts.add(match[1].toLowerCase());
  }
  return hosts.size === 1;
}
function proxySummary(p) {
  const proxy = p?.proxy;
  if (!proxy || !proxy.mode || proxy.mode === 'direct') return '直连';
  return `${proxy.mode.toUpperCase()} · ${proxy.host}:${proxy.port}${proxy.username ? ' · ' + proxy.username : ''}`;
}
function validProxyHost(host) {
  if (!host || host.length > 253 || /\s/.test(host)) return false;
  if (host.includes('://') || /[/@?#]/.test(host)) return false;
  return /^[a-zA-Z0-9._:\-\[\]]+$/.test(host);
}
function updateProxyFields() {
  const mode = $('proxy-mode').value || 'direct';
  const active = mode !== 'direct';
  $('proxy-fields').hidden = !active;
  if (active) {
    $('proxy-note').textContent = mode === 'socks5'
      ? 'SOCKS5 仅支持 TCP CONNECT；域名会交给代理端解析。用户名非空时启用用户名/密码认证。'
      : 'HTTP 代理通过 CONNECT 隧道连接上游；用户名非空时使用 Basic 认证。';
  } else {
    $('proxy-clear').checked = false;
    $('proxy-clear-label').hidden = true;
  }
}
function readProxyForm() {
  const mode = $('proxy-mode').value || 'direct';
  if (mode === 'direct') return { setting: { mode: 'direct' } };
  if (mode !== 'http' && mode !== 'socks5') return { error: '请选择直连、HTTP 或 SOCKS5 出站代理。' };
  const host = $('proxy-host').value.trim();
  const port = Number($('proxy-port').value);
  const username = $('proxy-user').value;
  const password = $('proxy-pass').value;
  if (!validProxyHost(host)) return { error: '请输入有效的代理地址（IP 或域名，不要包含协议、路径或查询参数）。' };
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: '代理端口必须在 1–65535 之间。' };
  if ([...username].length > 255 || [...password].length > 255) return { error: '代理用户名和密码不能超过 255 个字符。' };
  if (/[\r\n\0]/.test(username) || /[\r\n\0]/.test(password)) return { error: '代理用户名或密码包含不支持的字符。' };
  if (password && !username) return { error: '填写代理密码时也需要填写用户名。' };
  let proxyPassword;
  if (password !== '') proxyPassword = password;
  else if ($('proxy-clear').checked) proxyPassword = '';
  return { setting: { mode, host, port, username }, password: proxyPassword };
}
async function settings(change = null, comparison = false, onboarding = null) {
  if (blocked()) return;
  syncing = true;
  renderRail();
  if (selected && $('connection').open && !$('credentials').hidden) renderVault();
  $('apply').disabled = $('dismiss').disabled = $('delete-provider').disabled = true;
  const generation = lifetime;
  try {
    await flushKeyWrites();
    if (generation !== lifetime) return;
    const data = await invoke('settings', {change: change && {...change, version}});
    if (generation !== lifetime) return;
    if (typeof data.version !== 'string' || !Array.isArray(data.providers)) throw Error();
    const ids = new Set();
    for (const p of data.providers) {
      if (!/^[a-z][a-z0-9-]{0,39}$/.test(p.id) || ids.has(p.id) || !validateBases(p)) throw Error();
      ids.add(p.id);
    }
    const next = data.providers;
    for (const prior of providers) {
      const current = next.find(p => p.id === prior.id);
      if (!current?.enabled || prior.openai !== current.openai || prior.anthropic !== current.anthropic) {
        if(sessions.get(prior.id)?.key) window.TDRouter?.stop();
        sessions.delete(prior.id);
      }
    }
    const added = next.find(p => !providers.some(old => old.id === p.id));
    let last;
    if (!selected && !change) try {last=localStorage.getItem('td:last-provider');} catch {}
    selected = (change?.action === 'add' && added) || next.find(p => p.id === selected?.id) || next.find(p=>p.enabled && p.id===last) || next.find(p=>p.enabled) || next[0];
    version = data.version;
    providers = next;
    $('issue').hidden = true;
    if (!change || change.action === 'update') {
      try {
        const keys = await keyFile('load');
        if (generation !== lifetime) return;
        for (const p of providers) {
          if (!p.enabled) continue;
          const state = session(p), stored = keys[p.id];
          state.disk = typeof stored === 'string' && validKey(stored);
          if (state.disk && !state.key && !state.cleared) state.key = stored;
          if (state.disk && state.key === stored) state.diskStatus = '已保存到本机';
        }
      } catch { toast('本机密钥文件读取失败，原文件未改动。'); }
    }
    if (change) {
      let extra='';
      if(added && onboarding){
        const {wire,key,pass,model,ids,quick}=onboarding;
        const state=session(added);state.wire=wire;
        if(added.enabled)state.key=key;
        if (onboarding.disk && key && !pass && !await saveDisk(added)) extra='，密钥未保存，请重试';
        if(model){
          const c=channel();c.model=c.manual=model;if(ids.length)c.ids=ids;
          if(!rememberModel(added,wire,model))extra='，默认模型未能持久保存';
        }
        if(pass){
          try{const name=storageName(added.id);localStorage.setItem(name,await seal(name,pass,key));}
          catch{extra='，密钥加密失败，请在接入中心重新保存';}
        }
        if(quick)quick.callback({node:added.id,model,wire});
      }
      $(comparison?'compare':'editor').close();
      if(!comparison)resetOnboard();
      page = comparison?'proxy':onboarding?.quick?'tools':'board';
      if (change.action === 'delete') {
        try {
          localStorage.removeItem(storageName(change.id));
          localStorage.removeItem(`td:wire:${change.id}`);
          if(localStorage.getItem('td:last-provider')===change.id)localStorage.removeItem('td:last-provider');
          for(const wire of wires)localStorage.removeItem(`td:model:${change.id}:${wire}`);
          toast('服务商已删除');
        }
        catch { toast('服务商已删除，但未能清理本机密文。'); }
        try {await keyFile('delete',change.id);} catch {toast('服务商已删除，但本机密钥文件清理失败。');}
      } else toast(comparison?'已保存出站线路，新请求生效':'服务商配置已保存'+extra);
    }
  } catch {
    if (change) $(comparison?'compare-status':'editor-error').textContent = '保存失败，请核对地址、代理设置和名称。若配置已变化，请取消并重新读取。';
    else {
      window.TDRouter?.stop(); sessions.clear(); selected = undefined; providers = [];
      version = null;
      $('issue').hidden = false;
    }
  } finally {
    syncing = false;
    $('apply').disabled = $('dismiss').disabled = $('delete-provider').disabled = false;
    navigate(page);
  }
}
for (const [i,p] of presets.entries()) {
  const option = el('option',p.name || '自定义');
  option.value = String(i);
  $('preset').append(option);
}
function fillProvider(p) {
  for (const field of ['name',...wires]) $(field).value = p[field] || '';
  $('enabled').checked = p.enabled ?? true;
  $('keepalive').checked = p.keepalive ?? true;
  $('keepalive').disabled = !$('enabled').checked;
  const proxy = p.proxy || {mode: 'direct'};
  $('proxy-mode').value = proxy.mode || 'direct';
  $('proxy-host').value = proxy.host || '';
  $('proxy-port').value = proxy.port ? String(proxy.port) : '';
  $('proxy-user').value = proxy.username || '';
  $('proxy-pass').value = '';
  $('proxy-clear').checked = false;
  $('proxy-clear-label').hidden = !(p.proxyHasPassword && proxy.mode !== 'direct');
  $('proxy-pass').placeholder = p.proxyHasPassword ? '已保存密码；留空保留，输入新值可替换' : '无密码可留空';
  updateProxyFields();
  $('editor-error').textContent = '';
}
let quickTool=null, draftRevision=0, draftIDs=[];
function resetOnboard(){
  quickTool=null;
  for(const id of ['new-key','new-pass','new-model','proxy-pass'])$(id).value='';
  $('new-key').type='password';$('new-mask').textContent='显示';$('new-disk').checked=true;
  $('new-pass').hidden=true;$('new-remember').checked=false;
  invalidateDraft();
}
function invalidateDraft(){
  draftRevision++;draftIDs=[];$('new-list').replaceChildren();$('new-model').value='';
  $('new-info').textContent='可查询真实目录，也可手动填写模型 ID。不填写密钥时只保存节点。';
  $('new-refresh').disabled=false;
}
function drawDraftIDs(){
  const term=$('new-model').value.trim().toLowerCase();
  const shown=draftIDs.filter(id=>id.toLowerCase().includes(term));
  $('new-list').replaceChildren(...shown.slice(0,80).map(id=>action(id,()=>{
    $('new-model').value=id;
    for(const btn of $('new-list').children)btn.setAttribute('aria-pressed',String(btn.textContent===id));
  },'plain')));
  $('new-info').textContent=`${shown.length} / ${draftIDs.length} 个模型 · 输入筛选，点击设为默认${shown.length>80?'（显示前 80 个）':''}`;
}
function chooseWire(){
  $('new-wire').value=quickTool?.wire||(!$('openai').value.trim()&&$('anthropic').value.trim()?'anthropic':'openai');
  $('new-wire').disabled=!!quickTool;
}
function draftBases(){return {openai:$('openai').value.trim(),anthropic:$('anthropic').value.trim()};}
$('new-refresh').onclick=async()=>{
  const bases=draftBases(),wire=$('new-wire').value,key=$('new-key').value.trim(),proxy=readProxyForm();
  const info=$('new-info');$('editor-error').textContent='';
  if(!validateBases(bases)||!bases[wire])return info.textContent='请填写所选协议的可信 HTTPS 地址。';
  if(!validKey(key))return info.textContent='请先填写 API Key。';
  if(proxy.error)return info.textContent=proxy.error;
  const revision=++draftRevision;
  $('new-refresh').disabled=true;info.textContent='正在查询 '+new URL(bases[wire]).host+' …';
  draftIDs=[];$('new-list').replaceChildren();
  try{
    const {ids}=await invoke('discover_models',{request:{...bases,wire,key,proxy:proxy.setting,proxyPassword:proxy.password||''}});
    if(revision!==draftRevision)return;
    if(!Array.isArray(ids)||!ids.length||ids.some(x=>typeof x!=='string'||x.includes(key)))throw Error();
    draftIDs=ids;drawDraftIDs();
  }catch(e){if(revision===draftRevision)info.textContent=requestError(e,'目录不可用，请检查地址或手动填写模型 ID。');}
  finally{if(revision===draftRevision)$('new-refresh').disabled=false;}
};
$('new-model').oninput=()=>{if(draftIDs.length)drawDraftIDs();};
$('new-remember').onchange=()=>{ $('new-pass').hidden=!$('new-remember').checked;if($('new-pass').hidden)$('new-pass').value='';else $('new-disk').checked=false; };
$('new-disk').onchange=()=>{if($('new-disk').checked){$('new-remember').checked=false;$('new-remember').onchange();}};
$('new-mask').onclick=()=>{const hide=$('new-key').type==='text';$('new-key').type=hide?'password':'text';$('new-mask').textContent=hide?'显示':'隐藏';};
for(const id of ['openai','anthropic','new-key','proxy-host','proxy-port','proxy-user'])$(id).oninput=()=>{
  if(editing)return;
  if(id==='openai'||id==='anthropic'){chooseWire();$('new-key').value=$('new-pass').value='';}
  invalidateDraft();
};
$('new-wire').onchange=invalidateDraft;
function editProvider(p,quick=null) {
  if (blocked() || version == null) return;
  resetOnboard();quickTool=quick;
  editing = p;
  $('onboard').hidden=!!p;
  $('apply').textContent=quick?'保存并返回应用':p?'保存':'保存并使用';
  $('edit-title').textContent = p ? '编辑服务商' : '添加服务商';
  $('preset-label').hidden = $('openai').readOnly = $('anthropic').readOnly = !!p;
  $('preset').value = '0';
  $('delete-provider').hidden = !p;
  fillProvider(p || presets[0]);
  chooseWire();
  $('editor').showModal();
}
window.openProviderForTool=(wire,callback)=>editProvider(null,{wire,callback});
$('reload').onclick = $('retry').onclick = () => settings();
$('first-add').onclick = $('add').onclick = () => editProvider();
$('edit').onclick = () => {closeConnection();editProvider(selected);};
$('preset').onchange = () => {
  fillProvider(presets[$('preset').value]);$('new-key').value=$('new-pass').value='';chooseWire();invalidateDraft();
};
$('enabled').onchange = () => { $('keepalive').disabled = !$('enabled').checked; };
$('proxy-mode').onchange = () => {
  if(!editing)invalidateDraft();
  if ($('proxy-mode').value === 'direct') $('proxy-clear').checked = false;
  $('proxy-clear-label').hidden = $('proxy-mode').value === 'direct' || !editing?.proxyHasPassword;
  updateProxyFields();
};
$('proxy-pass').oninput = () => { if ($('proxy-pass').value) $('proxy-clear').checked = false;if(!editing)invalidateDraft(); };
$('dismiss').onclick = () => {resetOnboard();$('editor').close();};
$('editor').oncancel = e => { if (syncing) e.preventDefault();else resetOnboard(); };
$('apply').onclick = () => {
  const proxyForm = readProxyForm();
  if (proxyForm.error) { $('editor-error').textContent = proxyForm.error; return; }
  const meta = {name:$('name').value.trim(),enabled:$('enabled').checked,keepalive:$('keepalive').checked,proxy:proxyForm.setting};
  if (!meta.name) { $('editor-error').textContent = '请输入服务商名称。'; return; }
  if (editing) {
    if (proxyForm.password !== undefined) meta.proxyPassword = proxyForm.password;
    return settings({action:'update', id:editing.id, ...meta});
  }
  const bases = draftBases();
  if (!validateBases(bases)) {
    $('editor-error').textContent = '请使用同一公网域名的 HTTPS 地址，不含端口、凭据、参数或片段。';
    return;
  }
  if (proxyForm.password !== undefined) meta.proxyPassword = proxyForm.password;
  const key=$('new-key').value.trim(),model=$('new-model').value.trim(),wire=$('new-wire').value;
  const pass=$('new-remember').checked?$('new-pass').value:'';
  const error=msg=>{$('editor-error').textContent=msg;};
  if((key||model||quickTool)&&!bases[wire])return error('请填写所选协议的上游地址。');
  if(key&&!validKey(key))return error('请检查 API Key，不能包含空格。');
  if(key&&(!meta.enabled||[meta.name,model,...Object.values(bases)].some(v=>v.includes(key))))return error('请启用节点，密钥只能填写在 API Key 栏。');
  if(model&&(!/^[!-~]{1,512}$/.test(model)||model.startsWith('sk-')))return error('请填写有效的模型 ID，不要填写密钥。');
  if(quickTool&&(!meta.enabled||!model||wire!==quickTool.wire))return error('请选择应用支持的协议、启用服务商并填写模型 ID。');
  if($('new-remember').checked&&(!key||[...pass.trim()].length<12||pass.trim()===key))return error('请填写密钥，并设置至少 12 个字符的独立口令。');
  return settings({action:'add', ...meta, ...bases},false,{wire,key,model,pass,disk:$('new-disk').checked,ids:draftIDs,quick:quickTool});
};
$('delete-provider').onclick = async () => {
  if (editing && await ask(`删除 ${editing.name}？`, `节点 ${editing.id} 的接入地址将失效，临时对话、本机密钥和加密备份也会删除。已保存的历史需单独删除。`)) {
    await settings({action:'delete',id:editing.id});
  }
};

// Vault v1: random salt + nonce per write; bind the ciphertext to the provider.
const storageName = id => `turbodesk:v1:${id}`;
const utf8 = new TextEncoder();
async function vaultKey(password, salt) {
  const material = await crypto.subtle.importKey('raw', utf8.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({name:'PBKDF2',hash:'SHA-256',iterations:600000,salt}, material,
    {name:'AES-GCM',length:256}, false, ['encrypt','decrypt']);
}
function params(name, iv) { return {name:'AES-GCM', iv, additionalData:utf8.encode(name), tagLength:128}; }
async function seal(name, password, value) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await vaultKey(password,salt);
  const data = await crypto.subtle.encrypt(params(name,iv),key,utf8.encode(value));
  const encode = bytes => btoa(String.fromCharCode(...bytes));
  return JSON.stringify({v:1,salt:encode(salt),iv:encode(iv),ciphertext:encode(new Uint8Array(data))});
}
async function unseal(name, password, record) {
  const data = JSON.parse(record);
  const decode = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
  const salt = decode(data.salt), iv = decode(data.iv), ciphertext = decode(data.ciphertext);
  if (data.v !== 1 || salt.length !== 16 || iv.length !== 12 || ciphertext.length <= 16) throw Error();
  const key = await vaultKey(password,salt);
  const value = await crypto.subtle.decrypt(params(name,iv),key,ciphertext);
  return new TextDecoder().decode(value);
}
function validKey(key) { return /^[!-~]{1,8192}$/.test(key); }
const keyFile = (action,node,key) => invoke('provider_keys',{request:{action,version,...(node?{node}:{}),...(key?{key}:{})}});
let writes = Promise.resolve(), pendingSave;
function cancelPending() {
  if (pendingSave) clearTimeout(pendingSave.timer);
  pendingSave = null;
}
function flushKeyWrites() {
  if (pendingSave) saveDisk(pendingSave.provider);
  return writes;
}
function saveDisk(p, remove=false) {
  if (pendingSave?.provider === p) cancelPending();
  const state=session(p), key=state.key, revision=version;
  if (!remove && !validKey(key)) {toast('请先输入有效的密钥。');return Promise.resolve(false);}
  state.diskStatus = remove ? '删除中…' : '保存中…';
  if (selected===p && $('connection').open && !$('credentials').hidden) renderVault();
  writes = writes.then(async()=>{
    try {
      if (revision!==version || !providers.includes(p)) throw Error();
      await keyFile(remove?'delete':'save',p.id,remove?undefined:key);
      state.disk=!remove;
      if(state.key===key) state.diskStatus=remove?'':'已保存到本机';
      return true;
    } catch {
      state.diskStatus=remove?'删除失败':'保存失败';
      toast(`${p.name}：${state.diskStatus}，请检查本机密钥文件权限。`);
      return false;
    } finally { if (selected===p && $('connection').open && !$('credentials').hidden) renderVault(); }
  });
  return writes;
}
function setKey(value) {
  if (session().key === value) return;
  cancelPending();
  session().cleared = !value;
  session().diskStatus = value ? '未保存' : '';
  if(session().key){window.TDRouter?.stop();window.TDStudio?.clear();}
  session().key = value;
  session().channels.clear();
  $('messages').replaceChildren();
  $('catalog').replaceChildren();
  $('draft').value = $('search').value = '';
  renderRail();
}
function renderVault() {
  let saved = false, available = true;
  try { saved = localStorage.getItem(storageName(selected.id)) !== null; } catch { available = false; }
  const supported = !!window.crypto?.subtle && available;
  $('saved').textContent = session().diskStatus || (session().disk?'本机已保存 · 本次已清空':saved?'已有加密记录':'未保存');
  $('disk-auto').checked = session().autoSave !== false;
  $('disk-remove').hidden = !session().disk;
  $('disk-remove').disabled = blocked();
  $('disk-auto').disabled = $('disk-save').disabled = blocked() || !selected.enabled;
  $('unlock').hidden = $('delete-key').hidden = !saved;
  $('save-key').textContent = saved ? '覆盖保存' : '加密保存';
  $('legacy').hidden = !mac;
  for (const id of ['reload','edit','delete-key']) $(id).disabled = blocked();
  for (const id of ['key','forget','legacy','discover','to-models']) $(id).disabled = blocked() || !selected.enabled;
  for (const id of ['pass','unlock','save-key']) $(id).disabled = blocked() || !selected.enabled || !supported;
  $('vault-note').textContent = !supported ? '独立口令加密不可用，仍可使用本机配置文件。' : vaultBusy ? '正在处理…' :
    '口令备份需手动解锁，不会替代或删除本机明文记录。';
}
function renderAccess() {
  $('provider-name').textContent = selected.name;
  $('kind').textContent = selected.enabled ? '已启用' : '已停用';
  $('identity').textContent = `${selected.id} · ${new URL(selected.openai || selected.anthropic).host} · ${selected.enabled && selected.keepalive?'后台保活':'保活关闭'} · 出站 ${proxySummary(selected)}`;
  $('key').type='password';$('mask').textContent='显示';
  $('key').value = session().key;
  $('pass').value = '';
  renderVault();
  const list = $('endpoints');
  list.replaceChildren();
  function copyRow(text,label) {
    const row = el('div','','row');
    row.append(el('code',text),copyButton(text,label));
    list.append(row);
  }
  const base = `http://127.0.0.1:8787/${selected.id}`;
  if (!selected.enabled) list.append(el('small','启用服务商后即可复制接入地址。'));
  else {
    if (selected.openai) {
      list.append(el('small','OpenAI 兼容 · Base URL'));
      copyRow(base+'/v1','复制地址');
      list.append(el('small',`模型请求转发至 ${selected.openai}/chat/completions`));
    }
    if (selected.anthropic) {
      list.append(el('small','Claude Code · ANTHROPIC_BASE_URL'));
      const url = base+'/anthropic';
      copyRow(url,'复制地址');
      list.append(el('small',`消息转发至 ${selected.anthropic.replace(/\/v1$/,'')}/v1/messages`));
      copyRow(/Win/.test(navigator.platform) ? `$env:ANTHROPIC_BASE_URL='${url}'; claude` : `ANTHROPIC_BASE_URL=${url} claude`, '复制命令');
    }
  }
}
async function vault(op) {
  if (blocked()) return;
  const node = selected.id, name = storageName(node), generation = lifetime;
  const pass = $('pass').value, key = session().key;
  if (op === 'save' && !validKey(key)) { toast('请输入不含空格的有效密钥。'); $('key').focus(); return; }
  if ((op === 'save' && ([...pass.trim()].length < 12 || pass.trim() === key)) || (op === 'unlock' && !pass)) {
    toast(op === 'save' ? '请使用至少 12 个字符且不同于密钥的口令。' : '请输入本地加密口令。');
    $('pass').focus();
    return;
  }
  $('pass').value = '';
  vaultBusy = true;
  renderRail(); renderVault();
  try {
    if (op === 'legacy') {
      const value = await invoke('legacy_key',{node});
      if (generation !== lifetime) return;
      if (!validKey(value)) throw Error();
      setKey(value);
      toast('已临时导入。如需保留，请另行加密保存。');
      return;
    }
    const record = localStorage.getItem(name);
    if (op === 'delete') {
      if (!await ask('删除本地密钥？', `将删除 ${selected.name} 的加密记录并清空输入和对话。无法撤销。`)) return;
    } else if (op === 'save' && record !== null && !await ask('覆盖已保存的密钥？','旧密钥及口令将无法恢复。')) return;
    const result = op === 'save' ? await seal(name,pass,key) : op === 'unlock' ? await unseal(name,pass,record) : null;
    if (generation !== lifetime) return;
    if (localStorage.getItem(name) !== record) { toast('记录已更改，请重试。'); return; }
    if (op === 'save') { localStorage.setItem(name,result); toast('已在本机加密保存'); }
    else if (op === 'unlock') { setKey(result); toast('已解锁'); }
    else { localStorage.removeItem(name); setKey(''); toast('已删除本地记录'); }
  } catch {
    toast(op === 'legacy' ? '旧版钥匙串无记录或未获授权。' : op === 'unlock' ? '解锁失败，请检查口令和加密记录。' : '操作失败，请检查本机存储权限和空间。');
  } finally {
    vaultBusy = false;
    if ($('connection').open) {renderRail();showConnection();} else navigate(page);
  }
}
$('key').oninput = event => {
  if (blocked()) return;
  const p=selected;
  setKey($('key').value.trim());
  renderVault();
  if (session().autoSave===false || !validKey(session().key)) return;
  if (event?.inputType==='insertFromPaste') return saveDisk(p);
  cancelPending();
  pendingSave={provider:p,timer:setTimeout(()=>saveDisk(p),650)};
};
$('key').onblur = flushKeyWrites;
$('disk-auto').onchange = () => {
  session().autoSave=$('disk-auto').checked;
  if(!session().autoSave) cancelPending();
  else if(session().key) saveDisk(selected);
};
$('disk-save').onclick = () => saveDisk(selected);
$('disk-remove').onclick = async () => {
  const p=selected;
  if(!blocked() && await ask('删除本机密钥？',`删除 ${p.name} 的配置文件记录并清空当前输入。独立口令备份不受影响。`) && selected===p && await saveDisk(p,true) && selected===p){setKey('');renderAccess();}
};
$('mask').onclick = () => {
  const hide = $('key').type === 'text';
  $('key').type = hide ? 'password' : 'text';
  $('mask').textContent = hide ? '显示' : '隐藏';
};
$('forget').onclick = () => { setKey(''); renderAccess(); $('key').focus(); };
$('save-key').onclick = () => vault('save');
$('unlock').onclick = () => vault('unlock');
$('delete-key').onclick = () => vault('delete');
$('legacy').onclick = () => vault('legacy');

function needKey() {
  showConnection();
  toast('请先输入或解锁当前服务商的 API Key。');
  $('key').focus();
}
function selectModel(raw) {
  if (blocked() || !selected.enabled) return;
  const model = raw.trim();
  if (!validKey(session().key)) { needKey(); return; }
  if (/^sk-/i.test(model) || model.includes(session().key) || !model || model.length > 512 || /[\r\n\0]/.test(model)) {
    toast('请输入有效的模型 ID。'); $('search').focus(); return;
  }
  const c=channel();
  c.model=c.manual=model;
  c.search='';
  pickerOrigin=null;
  const saved=rememberModel(selected,session().wire,model);
  if(page==='studio') {
    window.TDStudio?.keepDraftForSelection();
    navigate('studio');
  } else {
    navigate('chat');
    $('draft').focus();
  }
  if(!saved) toast('本次选择已生效，但未能保存到本机。');
}
const boardStats = new Map();
function updateBoardStats() {
  if (page !== 'board') return;
  $('model-probe').disabled = measuring !== null || !providers.some(p=>p.enabled);
  $('model-probe').textContent = measuring !== null ? '测速中…' : '测试速度';
  for (const [id,{delay,usage}] of boardStats) {
    const probe = metrics?.probes?.[id], route = metrics?.routes?.[id];
    delay.textContent = probe?.error ? '测速失败' : Number.isFinite(probe?.warm_ms) ? `${Math.round(probe.warm_ms)} ms` : '未测速';
    usage.textContent = !metrics ? '网关未连接' : route?.requests ? `${route.requests} 次请求 · ${route.tokens ?? '—'} 输出 Token` : '暂无用量数据';
  }
}
function boardIcon(host, name) {
  const icon = {'api.openai.com':'chatgpt','api.anthropic.com':'claude','generativelanguage.googleapis.com':'gemini','dashscope.aliyuncs.com':'qwen'}[host];
  const mark = el('span','','board-mark');
  if (icon) {
    const img = el('img'); img.alt = ''; img.src = `icons/${icon}.png`; mark.append(img);
  } else mark.textContent = Array.from(name)[0]?.toUpperCase() || '＋';
  mark.setAttribute('aria-hidden','true');
  return mark;
}
function renderBoard() {
  boardStats.clear();
  $('board-count').textContent = `${providers.length} 个接入`;
  const cards = providers.map(p=>{
    const state = sessions.get(p.id), wire = state?.wire || (p.openai?'openai':'anthropic');
    const host = new URL(p[wire]).host;
    let model = state?.channels.get(wire)?.model;
    if (!model) try { model = localStorage.getItem(`td:model:${p.id}:${wire}`); } catch {}
    const card = el('article','',p === selected ? 'board-card current' : 'board-card');
    const head = el('div','','row'), detail = el('div','','row'), foot = el('div','','row');
    const open = pick => {
      if (blocked() || !providers.includes(p)) return;
      selected = p;
      navigate('board');showConnection(pick);
    };
    const name = action(p.name,()=>open(false),'board-name'); name.title = `${p.name} · 管理密钥与接入地址`;
    const edit = action('编辑',()=>editProvider(p),'plain push');
    head.append(boardIcon(host,p.name),name,edit);
    const delay = el('small',p.enabled?'未测速':'已停用','push'); delay.title = '服务商连接池延迟';
    const label = el('code',model || '未选择模型'); label.title = model || '';
    detail.append(label,delay);
    const usage = el('small',p.enabled?'暂无用量数据':'不转发请求'); usage.title = '本次网关运行期间的服务商用量';
    if (p.enabled) boardStats.set(p.id,{delay,usage});
    const ready = p.enabled && validKey(state?.key || '');
    const manage = action(!p.enabled?'管理':ready?'选择模型 →':'配置密钥 →',()=>open(ready),'plain push');
    foot.append(usage,manage);
    const address = el('small',host,'board-host'); address.title = host;
    card.append(head,detail,address,foot);
    return card;
  });
  const add = action('＋ 添加模型',()=>editProvider(),'board-new');
  add.append(el('small','OpenAI / Anthropic API'));
  add.disabled = $('board-add').disabled = $('add').disabled;
  $('board-grid').replaceChildren(...cards,add);
  $('preset-list').replaceChildren(...presets.slice(1).map((preset,i)=>{
    const button = action('',()=>{
      if ($('add').disabled) return;
      editProvider(); $('preset').value = String(i+1); $('preset').onchange();
    },'row');
    button.disabled = add.disabled;
    const host = new URL(preset.openai || preset.anthropic).host;
    button.title = `添加 ${preset.name} · ${host}`;
    button.append(boardIcon(host,preset.name),el('span',preset.name),el('span','＋','push'));
    return button;
  }));
  updateBoardStats();
}
$('board-add').onclick = () => editProvider();
$('model-probe').onclick = () => runProbe(null);
$('model-usage').onclick = async () => {
  await refresh();
  if (page === 'board') toast(metrics?'已刷新网关用量':'网关未连接');
};
let starsOnly=false;
function renderModels() {
  const c=channel(), all=$('model-scope').value==='all', studio=window.TDStudio;
  const scan=studio?.scanState(), loading=all?scan?.scanning:c.loading;
  const term=c.search.trim().toLowerCase();
  const pool=studio ? studio.models(all) : (c.ids||[]).map(model=>({p:selected,wire:session().wire,model}));
  const matches=pool.filter(({p,wire,model,star})=>(!starsOnly||star) && (all?[p.name,wire,model].join(' '):model).toLowerCase().includes(term));
  $('connection-wires').hidden=all || $('connection-wires').children.length<2;
  $('connection-title').textContent=all?'全部线路 · 选择模型':`${selected.name} · 选择模型`;
  $('connection-switch').hidden=all;
  $('only-stars').setAttribute('aria-pressed',String(starsOnly));
  $('search').placeholder=all?'搜索服务商、协议或模型 ID':'搜索或直接输入模型 ID';
  if ($('search').value!==c.search) $('search').value=c.search;
  $('query').disabled=blocked()||!!loading||!!scan?.scanning;
  $('query').textContent=loading?'查询中…':all?'查询全部已解锁节点':c.ids?'刷新模型':'查询模型';
  $('use').hidden=all||!term||matches.some(entry=>entry.model===c.search.trim());
  $('use').textContent='手动使用此 ID';
  $('use').disabled=blocked()||!selected.enabled;
  const info=all?scan?.summary:c.error;
  const empty=starsOnly?'暂无匹配的收藏':term?'没有匹配的模型':all?'点击查询以读取已解锁节点':!session().key?'请先配置密钥':'查询模型或直接输入模型 ID';
  $('catalog-note').textContent=loading?'正在读取模型…':[info,matches.length?`${matches.length} ${all?'条线路':'个模型'}`:info?'':empty].filter(Boolean).join(' · ');
  $('more').hidden=matches.length<=c.limit;
  $('catalog').replaceChildren(...matches.slice(0,c.limit).map(entry=>{
    const {p,wire,model,star}=entry;
    const active=p===selected&&wire===session().wire&&model===c.model;
    const item=el('div','','row model-choice'+(active?' selected':''));
    const label=el('div','','model-label'),actions=el('div','','row');
    label.append(el('code',model));
    if(all)label.append(el('small',`${p.name} · ${wire}`));
    const choose=action(page==='studio'?'选用':active?'继续对话':'对话',()=>{
      if(blocked()||!providers.includes(p)||!p.enabled||!p[wire])return;
      selected=p;session().wire=wire;selectModel(model);
    });
    choose.disabled=blocked();
    actions.append(copyButton(model,'复制 ID'),choose);
    if(studio){
      const fav=action(star?'★':'☆',()=>studio.toggleStar(entry),'plain model-star');
      fav.title=star?'取消收藏':'收藏模型';fav.setAttribute('aria-label',fav.title+' '+model);fav.setAttribute('aria-pressed',String(star));
      item.append(fav);
    }
    item.append(label,actions);
    return item;
  }));
}
$('model-scope').onchange=()=>{channel().limit=60;renderModels();};
$('only-stars').onclick=()=>{starsOnly=!starsOnly;channel().limit=60;renderModels();};
function requestArgs() {
  return {node:selected.id, anthropic:session().wire === 'anthropic', key:session().key};
}
function requestError(error, fallback) {
  const code = String(error).match(/\b(401|403|404|429)\b/)?.[1];
  return ({401:'密钥无效，请核对服务商。',403:'账户权限不足。',404:'该协议或模型不可用。',429:'请求过于频繁，请稍后重试。'})[code] || fallback;
}
async function queryModels() {
  const c = channel();
  if (blocked() || c.loading || !selected.enabled) return;
  if (!validKey(session().key)) { needKey(); return; }
  const args = requestArgs();
  c.loading = true;
  c.search = c.error = '';
  c.limit = 60;
  showConnection(true);
  try {
    const ids = await invoke('models', args);
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id.trim() || id.includes(args.key))) throw Error();
    c.ids = [...new Set(ids)].sort();
  } catch (e) {
    c.ids = null;
    c.error = requestError(e,'查询失败，请检查服务商和协议，或手动填写模型 ID。');
  } finally {
    c.loading = false;
    // A key change invalidates the channel rather than reusing its results.
    if ($('connection').open && !$('picker').hidden && selected && c === channel()) renderModels();
  }
}
$('discover').onclick = queryModels;
$('query').onclick=()=>$('model-scope').value==='all'?window.TDStudio.scan():queryModels();
$('choose').onclick = $('to-models').onclick = () => showConnection(true);
$('search').oninput = () => { channel().search = $('search').value; channel().limit = 60; renderModels(); };
$('more').onclick = () => { channel().limit += 60; renderModels(); };
$('use').onclick=()=>{if(!$('use').hidden)selectModel($('search').value);};
$('search').onkeydown=e=>{
  if(e.key==='Escape'&&!e.isComposing){
    e.preventDefault();
    if($('search').value){
      $('search').value='';
      $('search').oninput();
    }else if(!vaultBusy)navigate(page);
    return;
  }
  if(e.key!=='Enter'||e.isComposing)return;
  e.preventDefault();
  const model=$('search').value.trim();
  if(!model)return;
  if($('model-scope').value==='all')return toast('请选择列表中对应的服务商和模型。');
  const c=channel();
  const exact=window.TDStudio ? window.TDStudio.models(false).some(m=>m.model===model&&(!starsOnly||m.star)) : c.ids?.includes(model);
  if(exact)selectModel(model);
  else toast('请从结果中选择模型，或点击「手动使用此 ID」。');
};

// Only completed pairs enter history. A failed/cancelled request retains the
// draft for retry, without sending the partial answer on the next turn.
function message(role, content, copy = true) {
  const wrapper = el('div','',`message ${role}`);
  const label = el('div','','row');
  label.append(el('small',role === 'user' ? '我' : channel().model));
  if (copy) label.append(copyButton(content));
  const formatted=role==='assistant' && copy && window.TDHistory;
  const body = el(formatted?'div':'p',content);
  if(formatted)window.TDHistory.markdown(body,content);
  wrapper.append(label, body);
  $('messages').append(wrapper);
  return body;
}
function bottom() { $('conversation').scrollTop = $('conversation').scrollHeight; }
function renderSpeed() {
  if (page !== 'chat' || !selected) return;
  const t = thread(), s = pendingChat?.speed || t.speed;
  const duration = ms => ms == null ? '—' : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms/1000).toFixed(2)} s`;
  $('speed-rounds').textContent = `${t.messages.length / 2} 轮`;
  $('speed-first').textContent = duration(s?.first == null || s.streamed === false ? null : s.first - s.start);
  $('speed-time').textContent = duration(s ? (s.end ?? performance.now()) - s.start : null);
  const tokens = Number.isSafeInteger(s?.output) && s.output > 0;
  $('speed-output').textContent = tokens ? `${s.output} tok` : s?.chars ? `${s.chars} 字符` : '—';
  const span = s?.first == null ? 0 : s.last - s.first;
  let rate = pendingChat ? (s.first == null ? '等待首字' : '生成中') : '— tok/s';
  if (s?.streamed !== false && span >= 100) {
    const count = tokens ? s.output - 1 : s.chars - s.firstChars;
    if (count > 0) rate = `${(count * 1000 / span).toFixed(1)} ${tokens ? 'tok/s' : '字符/s'}`;
  }
  $('speed-rate').textContent = rate;
  const cache = $('speed-cache');
  cache.hidden = !(s?.input > 0 && Number.isSafeInteger(s.cached) && s.cached >= 0 && s.cached <= s.input);
  cache.textContent = cache.hidden ? '' : `缓存命中 ${Math.round(100*s.cached/s.input)}%`;
}
function chatControls() {
  const t = thread();
  const ready = validKey(session().key) && !!channel().model && selected.enabled;
  $('send').disabled = blocked() || !ready || !t.draft.trim();
  $('send').hidden = !!pendingChat;
  $('stop').hidden = !pendingChat;
  $('stop').disabled = !!pendingChat?.cancelled;
  $('draft').disabled = !!pendingChat || !ready;
  window.TDVoice?.sync();
  $('draft').placeholder = ready ? '输入消息，或直接说出来…' : '配置密钥并选择模型后，即可开始对话';
  $('clear-chat').disabled = blocked() || !(t.messages.length || t.draft);
  $('choose').disabled = blocked();
  $('chat-note').textContent = pendingChat ? (pendingChat.cancelled ? '正在停止…' : '正在回答…') :
    t.note || (mac ? '⌘ + Enter 发送' : 'Ctrl + Enter 发送');
}
function renderChat() {
  if(!selected){
    $('welcome').hidden=false;$('hint').textContent='添加第一个服务商，开始你的对话。';
    $('start').hidden=false;$('start').textContent='＋ 添加服务商';$('start').disabled=$('add').disabled;
    $('messages').replaceChildren();$('draft').value='';$('draft').disabled=true;
    $('chat').setAttribute('data-home','true');$('starters').hidden=true;
    $('recent').replaceChildren();$('choose').textContent='选择模型';$('choose').disabled=true;
    $('voice').disabled=$('prompt-plugin').disabled=$('send').disabled=true;
    $('speed-rounds').textContent='0 轮';$('speed-rate').textContent='— tok/s';
    for(const id of ['speed-first','speed-output','speed-time'])$(id).textContent='—';
    $('speed-cache').hidden=true;window.refreshSilk?.();return;
  }
  const c = channel(), t = thread();
  const keyed = validKey(session().key);
  $('choose').textContent = c.model || '选择模型';
  $('choose').title = c.model;
  $('welcome').hidden = !!t.messages.length || !!pendingChat;
  $('chat').setAttribute('data-home',String(!$('welcome').hidden));
  $('starters').hidden=$('welcome').hidden||!keyed||!c.model;
  $('voice').disabled=$('prompt-plugin').disabled=false;
  $('recent').replaceChildren();
  if(!$('welcome').hidden)window.TDHistory?.recent?.($('recent'));
  window.refreshSilk?.();
  $('hint').textContent = !keyed ? `先为 ${selected.name} 配置密钥，再选择模型。` : !c.model ?
    '从模型管理卡片选择模型，或直接输入模型 ID。' : `消息将发送至 ${selected.name} · ${c.model}`;
  $('start').textContent = keyed ? '选择模型 →' : '配置 API Key →';
  $('start').hidden = keyed && !!c.model;
  $('start').disabled = blocked();
  $('messages').replaceChildren();
  for (const entry of t.messages) message(entry.role,entry.content);
  if (pendingChat) {
    message('user',pendingChat.content);
    pendingChat.body = message('assistant',pendingChat.answer || '正在等待回复…',false);
  }
  $('draft').value = pendingChat ? '' : t.draft;
  chatControls();
  renderSpeed();
  bottom();
}
async function send() {
  const t = thread(), content = t.draft.trim(), model = channel().model;
  if (blocked() || !content || !model || !validKey(session().key) || !selected.enabled) return;
  const messages = [...t.messages,{role:'user',content}];
  const speed = {start:performance.now(), chars:0};
  const request = {content, answer:'', cancelled:false, speed};
  t.speed = null;
  pendingChat = request;
  navigate('chat');
  const timer = setInterval(renderSpeed,250);
  try {
    const onText = new Channel();
    onText.onmessage = chunk => {
      if (pendingChat !== request || request.cancelled || typeof chunk !== 'string' || !chunk) return;
      speed.last = performance.now();
      speed.chars += Array.from(chunk).length;
      if (speed.first == null) {
        speed.first = speed.last;
        speed.firstChars = speed.chars;
        renderSpeed();
      }
      request.answer += chunk;
      if (!request.body) return;
      const box = $('conversation');
      const follow = box.scrollHeight - box.scrollTop - box.clientHeight < 70;
      request.body.textContent = request.answer;
      if (follow) bottom();
    };
    const usage = await invoke('chat',{...requestArgs(), model, messages, onText});
    if (pendingChat !== request || request.cancelled) return;
    if (!request.answer) throw Error();
    t.speed = {...speed, end:performance.now(), output:usage?.output, input:usage?.input,
      cached:usage?.cached, streamed:usage?.streamed};
    t.messages = [...messages,{role:'assistant',content:request.answer}];
    window.TDHistory?.record({node:selected.id,wire:session().wire,model,messages:t.messages});
    if(page==='history')window.TDHistory?.render();
    t.draft = t.note = '';
  } catch (e) {
    t.note = requestError(e,'回复中断，请检查密钥、协议和模型权限。');
  } finally {
    clearInterval(timer);
    if (request.cancelled) t.note = '已停止，本轮未加入上下文。';
    if (pendingChat === request) {
      pendingChat = null;
      navigate(page);
      if (page === 'chat') $('draft').focus();
    }
  }
}
$('start').onclick = () => {
  if(!selected){editProvider();return;}
  if (validKey(session().key)) showConnection(true);
  else { showConnection(); $('key').focus(); }
};
for(const [id,text] of Object.entries({code:'请审查下面的代码，给出需要优先修复的问题和验证方法：',proxy:'请帮我诊断以下网络连接问题，区分网关、代理和上游服务：',notes:'请把以下内容整理为重点、待确认事项和下一步行动：'})){
  $('suggest-'+id).onclick=()=>{if(blocked()||!selected)return;const t=thread();t.draft=text+'\n'+t.draft;$('draft').value=t.draft;chatControls();$('draft').focus();};
}
$('draft').oninput = () => { thread().draft = $('draft').value; chatControls(); };
$('draft').onkeydown = e => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) { e.preventDefault(); send(); }
};
$('send').onclick = send;
$('stop').onclick = async () => {
  const request = pendingChat;
  if (!request || request.cancelled) return;
  request.cancelled = true;
  chatControls();
  try { await invoke('cancel'); }
  catch { toast('停止请求失败，本轮不会加入上下文。'); }
};
$('clear-chat').onclick = async () => {
  if (!blocked() && await ask('清空当前对话？','当前模型的对话与草稿将被清除。已保存的历史请在历史会话中单独删除。')) {
    window.TDVoice?.cancel();
    channel().threads.delete(channel().model);
    renderChat();
  }
};

let metrics, checking = false, measuring = null;
const proxyRows = new Map();
const routeLabels = {direct:'直连',http:'HTTP 代理',socks5:'SOCKS5 代理'};
let comparison;
function resetComparison(){
  const c=comparison;
  c.results=null;c.choice=null;
  $('compare-status').textContent='当前出站：'+proxySummary(c.provider)+'。测速不会改变当前线路。';
  drawChoices();
}
function drawChoices(){
  const c=comparison;
  $('compare-rows').replaceChildren(...Object.entries(routeLabels).map(([mode,title])=>{
    const result=c.results?.results.find(x=>x.mode===mode);
    const row=el('label','','row wrap'),radio=el('input');
    radio.type='radio';radio.name='outbound';radio.value=mode;
    radio.checked=c.choice===mode;radio.disabled=c.busy||!result?.ms;
    radio.onchange=()=>{if(radio.checked){c.choice=mode;drawChoices();}};
    row.append(radio,el('strong',title));
    if(c.results?.fastest===mode)row.append(el('span','推荐','tag'));
    if(result)row.append(el('small',`${result.success}/3 成功`,'push'),el('strong',result.ms?`${result.ms.toFixed(1)} ms`:'不可用'));
    else row.append(el('small',c.busy?'测速中…':'未测速','push'));
    return row;
  }));
  $('compare-save').disabled=c.busy||!c.choice;
  $('compare-run').disabled=$('compare-auto').disabled=c.busy;
  $('compare-host').disabled=$('compare-port').disabled=c.busy||!!c.provider.proxy?.username;
}
function openComparison(p){
  if(blocked()||measuring!==null){toast('请等待当前操作完成');return;}
  comparison={provider:p,version,busy:false};
  $('compare-title').textContent=`${p.name} · 线路对比`;
  $('compare-host').value=p.proxy?.host||'127.0.0.1';
  $('compare-port').value=String(p.proxy?.port||12451);
  resetComparison();$('compare').showModal();
}
async function compareNow(auto){
  const c=comparison;
  if(!c||c.busy)return;
  const host=$('compare-host').value.trim(),port=Number($('compare-port').value);
  const note=$('compare-status');
  if(!validProxyHost(host)||!Number.isInteger(port)||port<1||port>65535||port===8787){resetComparison();note.textContent='请输入有效的代理主机和端口，不能使用网关端口 8787。';return;}
  const select=()=>{
    c.choice=c.results.fastest||null;
    note.textContent=c.choice?`已选中${routeLabels[c.choice]}，保存后生效。`:'没有稳定可用的线路，已保留原设置。';
  };
  if(auto&&c.results?.fastest&&c.host===host&&c.port===port&&Date.now()-c.finished<60000){select();drawChoices();return;}
  c.busy=true;c.choice=null;c.results=null;c.host=host;c.port=port;drawChoices();
  note.textContent='正在比较三条线路，最长约 25 秒…';
  try {
    const data=await invoke('compare_routes',{id:c.provider.id,version:c.version,host,port});
    if(comparison!==c)return;
    c.results=data;c.finished=Date.now();
    if(auto||!data.fastest)select();
    else note.textContent=`推荐${routeLabels[data.fastest]}。可手动选择，或点击自动选择。`;
  } catch {note.textContent='测速失败，请检查代理地址或重新读取服务商配置。';}
  finally {c.busy=false;if(comparison===c)drawChoices();}
}
$('compare-host').oninput=$('compare-port').oninput=resetComparison;
$('compare-run').onclick=()=>compareNow(false);
$('compare-auto').onclick=()=>compareNow(true);
$('compare-close').onclick=()=>{if(!syncing){comparison=null;$('compare').close();}};
$('compare').oncancel=e=>{if(syncing)e.preventDefault();else comparison=null;};
$('compare-save').onclick=async()=>{
  const c=comparison;
  if(!c||!c.choice||c.busy||blocked())return;
  if(c.version!==version||Date.now()-c.finished>60000||c.host!==$('compare-host').value.trim()||c.port!==Number($('compare-port').value)){resetComparison();$('compare-status').textContent='结果已过期，请重新测速。';return;}
  const p=c.provider,mode=c.choice;
  const proxy=mode==='direct'?{mode}:{mode,host:c.host,port:c.port};
  if(p.proxy?.mode===mode)proxy.username=p.proxy.username||'';
  const change={action:'update',id:p.id,proxy};
  if(p.proxy?.mode!==mode && (p.proxyHasPassword||p.proxy?.username)){
    if(!await ask('切换出站线路？','切换将清除当前代理的认证信息。不会删除模型 API Key。'))return;
    change.proxyPassword='';
  }
  c.busy=true;drawChoices();
  try{await settings(change,true);}finally{c.busy=false;if(comparison===c)drawChoices();}
};
function renderProxy() {
  proxyRows.clear();
  $('proxy-count').textContent = `${providers.filter(p=>p.enabled).length} / ${providers.length} 已启用`;
  const ordered = [selected,...providers.filter(p=>p.id!==selected.id)];
  $('proxy').scrollTop=0;
  $('proxy-list').replaceChildren(...ordered.map(p=>{
    const card=el('article','','card'), header=el('div','','row wrap');
    if(p.id===selected.id)card.className+=' current-provider';
    const manage=action('管理',()=>{if(!blocked()){selected=p;showConnection();}},'plain');
    header.append(el('h3',p.name),el('span',!p.enabled?'已停用':p.keepalive?'保活 30 秒':'保活关闭','tag'),el('span',`出站 ${proxySummary(p)}`,'tag'),el('code',p.id,'push'),manage);
    if(p.id===selected.id)header.append(el('small','当前节点'));
    card.append(header);
    if(!p.enabled){card.append(el('small','已停用，不转发新请求。'));return card;}
    for(const wire of wires.filter(w=>p[w])) {
      const claude=wire==='anthropic';
      const base=`http://127.0.0.1:8787/${p.id}/${claude?'anthropic':'v1'}`;
      const upstream=claude ? p.anthropic.replace(/\/v1$/,'')+'/v1/messages' : p.openai+'/chat/completions';
      const route=el('div','','proxy-route'), row=el('div','','row wrap');
      row.append(el('strong',claude?'Claude Code':'OpenAI'),el('code',base),copyButton(base,'复制入口'));
      route.append(row,el('small',`转发到 → ${upstream}`));card.append(route);
    }
    const result=el('small','','probe-result'),test=action('单节点测速',()=>runProbe(p.id),'push');
    const line=el('div','','row wrap');line.append(result,test,action('线路对比',()=>openComparison(p),'primary'));card.append(line);
    proxyRows.set(p.id,{test,result});return card;
  }));
  updateProxy();
}
function updateProxy(){
  const time=value=>new Date(value).toLocaleTimeString();
  const ms=value=>Number.isFinite(value)&&value>0?`${value.toFixed(1)} ms`:'—';
  for(const [id,{test,result}] of proxyRows){
    test.disabled=measuring!==null;
    test.textContent=measuring===id?'测速中…':'单节点测速';
    const p=metrics?.probes?.[id];
    if(!p){result.textContent=metrics?'还没有探测记录':'网关未连接';continue;}
    const pool=p.error||`连接池 ${ms(p.warm_ms)} · ${p.reused?'复用':'新建'} · ${p.protocol} · HTTP ${p.status}`;
    const provider=providers.find(x=>x.id===id),coldLabel=provider?.proxy&&provider.proxy.mode!=='direct'?'冷连接':'冷直连';
    const cold=p.cold_checked&&!p.cold_checked.startsWith('0001')?` · ${coldLabel} ${p.cold_status?ms(p.cold_ms):'失败'} (${time(p.cold_checked)})`:'';
    result.textContent=`${p.checked?time(p.checked)+' · ':''}${pool}${cold}`;
  }
}
function renderMetrics() {
  const fmt = (n,unit='ms') => Number.isFinite(n) && n > 0 ? `${n.toFixed(1)} ${unit}` : '—';
  $('metrics').replaceChildren(...providers.map(p => {
    const card = el('article','','card'), heading = el('div','','row');
    heading.append(el('h3',p.name),el('span',!p.enabled?'已停用':p.keepalive?'自动保活':'保活关闭','tag push'));
    card.append(heading,el('small',p.id));
    if (!p.enabled) return card;
    const m = metrics?.routes?.[p.id], probe = metrics?.probes?.[p.id];
    const list = el('dl');
    for (const [name,value] of [
      ['请求数',metrics ? m?.requests || 0 : '—'],['流式样本',metrics ? m?.samples || 0 : '—'],
      ['首文本延迟',fmt(m?.ttft_ms)],['输出 Token',m?.tokens || '—'],['生成速度',fmt(m?.tokens_per_second,'t/s')],
      ['连接池延迟',probe?.error || fmt(probe?.warm_ms)],['冷连接延迟',fmt(probe?.cold_ms)],['传输协议',probe?.protocol || '—']
    ]) list.append(el('dt',name),el('dd',value));
    card.append(list);
    return card;
  }));
}
async function refresh() {
  if (checking) return;
  checking = true;
  try {
    metrics = await invoke('metrics');
    $('online').textContent = '本地网关在线';
    $('online').className = 'connected';
    $('updated').textContent = '更新于 ' + new Date().toLocaleTimeString();
  } catch {
    metrics = null;
    $('online').textContent = '网关连接中断';
    $('online').className = '';
    $('updated').textContent = '正在重试，请检查本机网关。';
  } finally {
    checking = false;
    if (page === 'monitor') renderMetrics();
    if (page === 'proxy') updateProxy();
    if (page === 'board') updateBoardStats();
  }
}
async function runProbe(node) {
  if(measuring!==null)return;
  measuring=node || '*';updateProxy();updateBoardStats();
  $('probe').disabled = true;
  $('probe').textContent = '正在测速…';
  try { await invoke('probe',{node}); await refresh(); }
  catch { toast('测速暂不可用，请稍后再试。'); }
  finally { measuring=null;updateProxy();updateBoardStats();$('probe').disabled = false; $('probe').textContent = '服务商测速'; }
}
$('probe').onclick = () => runProbe(null);
async function autostart(enabled = null) {
  const toggle = $('autostart');
  toggle.disabled = true;
  try {
    toggle.checked = await invoke('autostart',{enabled});
    $('auto-note').textContent = toggle.checked ? '已开启登录自启。' : '登录后不会自动启动。';
    toggle.disabled = false;
  } catch {
    if (enabled !== null) { toggle.checked = !enabled; toggle.disabled = false; }
    $('auto-note').textContent = '无法读取或修改登录项，请检查系统权限。';
  }
}
$('autostart').onchange = () => autostart($('autostart').checked);
$('quit').onclick = async () => {
  if (await ask('退出 TurboDesk？','内置网关将停止，独立常驻服务不受影响。未保存的密钥和对话将清空。')) {
    try { await invoke('quit'); } catch { toast('退出失败，请稍后重试。'); }
  }
};
function clearMemory() {
  cancelPending();
  window.TDVoice?.cancel();window.TDRouter?.stop();window.TDStudio?.clear();
  lifetime++;
  sessions.clear();
  if (pendingChat) invoke('cancel').catch(() => {});
  pendingChat = null;
  for (const id of ['key','pass','draft','search']) $(id).value = '';
  $('messages').replaceChildren();
  $('catalog').replaceChildren();
  navigate(page);
}
$('lock-all').onclick = async () => {
  if (!blocked() && await ask('清空所有临时数据？','将清除全部密钥输入、目录和对话。已保存的密文不会删除。')) {
    clearMemory(); toast('已清空临时数据');
  }
};
window.addEventListener('pagehide',clearMemory);
window.addEventListener('storage',() => { if (selected && $('connection').open && !$('credentials').hidden) renderVault(); });
navigate('chat');
settings();
refresh();
setInterval(refresh,3000);
autostart();
