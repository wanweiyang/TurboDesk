(() => {
  'use strict';
  const storageKey = 'turbodesk:history:v1';
  const limit = 100, capacity = 1_000_000; // UTF-16 units, leave space for the encrypted vault
  const links = new WeakMap();
  const privacy = '仅在本机明文保存开启后完成的问答，其他能访问本机的人可能看到内容。请勿发送密钥或敏感信息。关闭后保留已有记录，可单独清空。';

  // Project a fixed schema in both directions; never serialize an IPC request or provider.
  function clean({node, wire, model, messages}) {
    if (typeof node !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(node) ||
        !['openai','anthropic'].includes(wire) || typeof model !== 'string' || !model.trim() ||
        model.length > 512 || /[\r\n\0]/.test(model) || !Array.isArray(messages) ||
        !messages.length || messages.length % 2) throw Error();
    return {node, wire, model, messages:messages.map(({role, content}, i) => {
      if (role !== (i % 2 ? 'assistant' : 'user') || typeof content !== 'string') throw Error();
      return {role, content};
    })};
  }
  function load() {
    const raw = localStorage.getItem(storageKey);
    if (raw === null) return {enabled:false, items:[]};
    if (raw.length > capacity) throw Error();
    const {enabled, items} = JSON.parse(raw);
    if (typeof enabled !== 'boolean' || !Array.isArray(items) || items.length > limit) throw Error();
    return {enabled, items:items.map(item => {
      const {id, time} = item;
      if (typeof id !== 'string' || !Number.isSafeInteger(time) || time < 0 || time > 8640000000000000) throw Error();
      return {id, time, ...clean(item)};
    })};
  }
  function save(state) {
    let size = JSON.stringify(state).length;
    while (size > capacity && state.items.length > 1) {
      size -= JSON.stringify(state.items[state.items.length - 1]).length + 1;
      state.items.pop();
    }
    if (size > capacity) throw Error();
    localStorage.setItem(storageKey, JSON.stringify(state));
  }
  function record({node, wire, model, messages}) {
    try {
      const state = load();
      if (!state.enabled) return;
      // send() appends a pair without cloning prior messages. Only extend a saved
      // turn, so enabling history or deleting an entry never revives earlier text.
      const id = links.get(messages[messages.length - 3]);
      const prior = state.items.find(x => x.id === id && x.node === node && x.wire === wire && x.model === model);
      const pair = clean({node, wire, model, messages:messages.slice(-2)});
      const text = [model, ...pair.messages.map(m => m.content)].join('\n');
      const active = typeof sessions === 'undefined' ? [] : [...sessions.values()];
      if (/\bsk-[\w-]{12,}|\bbearer\s+\S{8,}/i.test(text) || active.some(s => s.key && text.includes(s.key))) {
        toast('本轮可能包含密钥，未保存到历史。');
        return;
      }
      const item = {...pair, id:prior?.id ?? crypto.getRandomValues(new Uint32Array(4)).join('-'), time:Date.now()};
      if (prior) item.messages = prior.messages.concat(pair.messages);
      state.items = [item, ...state.items.filter(x => x !== prior)].slice(0, limit);
      save(state);
      links.set(messages[messages.length - 1], item.id);
    } catch { toast('本轮历史未保存，请检查本机存储空间或记录大小。'); }
  }
  async function exportItem(item) {
    const text = [`${item.node} · ${item.wire} · ${item.model}`, new Date(item.time).toLocaleString(),
      ...item.messages.map(m => `${m.role === 'user' ? '我' : '助手'}：\n${m.content}`)].join('\n\n');
    try {
      const path = await window.exportText(`TurboDesk-${item.time}.txt`, text);
      if (path) toast(`已导出到 ${path}`);
    } catch { toast('导出失败，请检查文件权限和空间。'); }
  }
  function change(update) {
    try {
      const state = load();
      update(state);
      save(state);
      render();
    } catch { toast('历史设置未更改，请检查本机存储权限和空间。'); }
  }
  function card(item, name) {
    const box = el('article','','card'), row = el('div','','row wrap');
    const resume = action('继续对话', () => {
      const thread = clean(item);
      links.set(thread.messages[thread.messages.length - 1], item.id);
      return window.restoreThread(thread);
    },'primary');
    const remove = action('删除', async () => {
      if (await ask('删除这条历史？','不会清除对话页中的内容或已导出的文件。此操作无法撤销。')) {
        change(state => { state.items = state.items.filter(x => x.id !== item.id); });
      }
    },'danger');
    row.append(el('small',new Date(item.time).toLocaleString()), el('span',`${item.messages.length / 2} 轮`,'tag'),
      el('small',`${name} · ${item.wire} · ${item.model}`));
    const details = el('details'), preview = el('div','','history-preview');
    details.append(el('summary',item.messages[0].content.trim().slice(0,120) || '查看对话'),preview);
    details.ontoggle = () => {
      preview.replaceChildren();
      if (details.open) for (const m of item.messages) {
        const body = el('div',m.content);
        if (m.role === 'assistant') markdown(body,m.content);
        preview.append(el('small',m.role === 'user' ? '我' : '助手'), body);
      }
    };
    const actions = el('div','','row wrap');
    actions.append(resume,action('导出文本',() => exportItem(item)),remove);
    box.append(row,details,actions);
    return box;
  }
  function render() {
    const root = document.getElementById('history');
    let state;
    try { state = load(); }
    catch {
      root.replaceChildren(el('p','无法读取历史，已停止记录。请检查本机存储权限或重置历史。','error'),
        action('重置历史',async () => {
          if (!await ask('重置本机历史？','所有历史记录将被删除，且无法恢复。')) return;
          try { localStorage.removeItem(storageKey); render(); } catch { toast('重置失败。'); }
        },'danger'));
      return;
    }
    const settings = el('div','','card'), row = el('div','','row wrap');
    row.append(el('h2','本机历史'),el('span',state.enabled ? '记录中' : '已关闭','tag'),
      action(state.enabled ? '停止记录' : '开启记录',async () => {
        if (!state.enabled && !await ask('开启本机历史？',privacy)) return;
        change(next => { next.enabled = !state.enabled; });
      },state.enabled ? 'push' : 'push primary'));
    settings.append(row,el('small',privacy + ' 最多保留 100 条会话，约 100 万字符，超限时优先移除最早的会话。'));
    const tools = el('div','','row wrap'), search = el('input'), list = el('div','','history-list');
    search.type = 'search';
    search.placeholder = '搜索问答、模型或服务商';
    search.setAttribute('aria-label',search.placeholder);
    const clear = action('清空历史',async () => {
      if (await ask('清空所有本机历史？','此操作无法撤销。不会清除对话页中的内容或已导出的文件。')) change(next => { next.items = []; });
    },'danger');
    clear.disabled = !state.items.length;
    tools.append(search,clear);
    search.oninput = () => {
      const query = search.value.trim().toLowerCase();
      list.replaceChildren();
      for (const item of state.items) {
        const name = providers.find(p => p.id === item.node)?.name || item.node;
        if (!query || [name,item.node,item.model,item.wire,...item.messages.map(m => m.content)].some(s => s.toLowerCase().includes(query))) {
          list.append(card(item,name));
        }
      }
      if (!list.children.length) list.append(el('small',query ? '未找到匹配的会话。' : '暂无历史记录。开启后，完成的问答会显示在这里。'));
    };
    root.replaceChildren(settings,tools,list);
    search.oninput();
  }

  // Deliberately small Markdown subset. Only fixed element names are created;
  // raw HTML, links and image syntax remain inert text, including in tables.
  function inline(target, text) {
    const tokens = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|\*([^*\n]+)\*/g;
    let start = 0;
    for (const match of text.matchAll(tokens)) {
      const [,code,bold,del,em] = match;
      target.append(text.slice(start,match.index), el(code ? 'code' : bold ? 'strong' : del ? 'del' : 'em', code || bold || del || em));
      start = match.index + match[0].length;
    }
    target.append(text.slice(start));
    return target;
  }
  function cells(line) {
    const parts = [''];
    const row = line.trim().replace(/^\||\|$/g,'');
    for (let i = 0; i < row.length; i++) {
      if (row[i] === '|') parts.push('');
      else {
        if (row[i] === '\\' && row[i+1] === '|') i++;
        parts[parts.length - 1] += row[i];
      }
    }
    return parts.map(s => s.trim());
  }
  function markdown(element, text) {
    element.className = 'td-markdown';
    element.replaceChildren();
    // Avoid excessive DOM expansion for very large or marker-heavy responses.
    if (text.length > 200000 || (text.match(/[\n|`*~]/g) || []).length > 12000) {
      element.append(el('div',text,'td-line'));
      return;
    }
    const lines = text.replace(/\r\n?/g,'\n').split('\n');
    let list;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const bullet = /^\s*([-+*]|\d+\.)\s+(.+)$/.exec(line);
      if (bullet) {
        const tag = bullet[1].endsWith('.') ? 'ol' : 'ul';
        if (list?.tag !== tag) { list = {tag, node:el(tag)}; element.append(list.node); }
        list.node.append(inline(el('li'),bullet[2]));
        continue;
      }
      list = null;
      if (!line.trim()) continue;
      const fence = /^\s*(```|~~~)(.*)$/.exec(line);
      if (fence) {
        const start = ++i;
        while (i < lines.length && lines[i].trim() !== fence[1]) i++;
        const code = lines.slice(start,i).join('\n'), box = el('div','','td-code');
        const bar = el('div','','row'), pre = el('pre');
        bar.append(el('small',fence[2].trim() || '代码'),copyButton(code,'复制代码'));
        pre.append(el('code',code));
        box.append(bar,pre);
        element.append(box);
        continue;
      }
      if (line.includes('|') && lines[i+1]?.includes('|')) {
        const head = cells(line), separators = cells(lines[i+1]);
        if (head.length === separators.length && separators.every(s => /^:?-{3,}:?$/.test(s))) {
          const wrapper = el('div','','td-table'), table = el('table');
          function row(values, tag) {
            const tr = el('tr');
            for (const value of values) tr.append(inline(el(tag),value));
            table.append(tr);
          }
          row(head,'th');
          i++;
          while (lines[i+1]?.includes('|') && !/^\s*(```|~~~)/.test(lines[i+1])) row(cells(lines[++i]),'td');
          wrapper.append(table);
          element.append(wrapper);
          continue;
        }
      }
      const heading = /^(#{1,6})\s+(.+)$/.exec(line);
      if (heading) element.append(inline(el(`h${heading[1].length}`),heading[2]));
      else if (line.startsWith('>')) element.append(inline(el('blockquote'),line.slice(1).trimStart()));
      else element.append(inline(el('div','','td-line'),line));
    }
  }
  function recent(root){
    let state;
    try{state=load();}catch{return;}
    if(!state.enabled||!state.items.length)return;
    const head=el('div','','row');head.append(el('small','最近对话'),action('查看全部 →',()=>navigate('history'),'plain push'));
    root.append(head);
    for(const item of state.items.slice(0,2)){
      const button=action('',()=>{
        const saved=clean(item);
        links.set(saved.messages.at(-1),item.id);
        return window.restoreThread(saved);
      },'recent-item');
      button.append(el('span',item.messages[0].content.slice(0,100)),el('small',new Date(item.time).toLocaleDateString()));root.append(button);
    }
  }
  window.TDHistory = {render, record, markdown, recent};
})();
