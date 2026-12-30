(() => {
  'use strict';
  const apps = [
    ['claude-desktop','Claude 桌面端'], ['chatgpt','ChatGPT'], ['gemini','Gemini 桌面端'],
    ['deepseek-harness','DeepSeek Harness'], ['grok-build','Grok Build'], ['hermes','Hermes 桌面端'],
    ['mimo','MiMo 桌面端'], ['opencode-desktop','OpenCode 桌面端'], ['qoder','Qoder CN'],
    ['workbuddy','WorkBuddy'], ['workbuddy-ai','WorkBuddy AI'], ['grok-bot','Grok Bot'],
    ['claude','Claude Code'], ['grok','Grok Build CLI'],
    ['mimo-cli','MiMo CLI'], ['openclaw','OpenClaw'], ['opencode','OpenCode'], ['pi','Pi'],
    ['qwen','Qwen Code'], ['codex','Codex CLI']
  ].map(([id,name], index) => ({id,name,cli:index >= 12 ? id.replace(/-cli$/, '') : null}));
  const legacyAdapters = {
    claude:{wire:'anthropic',credential:'ANTHROPIC_AUTH_TOKEN',capabilities:['context1m']},
    codex:{wire:'openai',credential:'TURBODESK_API_KEY',capabilities:['context1m','webSearch']}
  };
  const capabilities = [
    ['image','Image','允许图片输入，不代表图片生成。'],
    ['context1m','1M 上下文','请求约 100 万 Token 的上下文，可能增加延迟和费用。'],
    ['webSearch','Web Search','联网搜索可能将搜索词发送到外部服务。']
  ];
  const guidance = {
    '技能':'在应用的技能或扩展管理中核对安装来源、权限与项目范围。启用前先检查技能包含的脚本。',
    'MCP':'在应用的 MCP 设置中核对服务器地址、启动命令与授权范围。优先使用只读权限，不要把令牌写进项目文件。',
    '记忆':'在应用的个性化或项目设置中查看记忆和项目指令。清理 TurboDesk 历史不会删除其他应用保存的内容。'
  };
  const storage = 'turbodesk:tools:v1';
  function read(key) {
    try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
  }
  const saved = read(storage);
  const ids = apps.map(a => a.id);
  const order = [...new Set([...(Array.isArray(saved?.order) ? saved.order.filter(id => ids.includes(id)) : []), ...ids])];
  const preferences = {};
  for (const id of ids) {
    const caps = saved?.preferences?.[id];
    preferences[id] = capabilities.map(([key]) => key).filter(key => Array.isArray(caps) && caps.includes(key));
  }
  function save() {
    try { localStorage.setItem(storage, JSON.stringify({order, preferences})); }
    catch { toast('无法保存到本机，此次偏好只在当前会话生效。'); }
  }
  const drafts = new Map(), statuses = new Map(), launchedAt = new Map();
  function adapterFor(app) {
    const status = statuses.get(app.id);
    if (!status || status.error) return null;
    return status.adapter === undefined ? legacyAdapters[app.id] : status.adapter;
  }
  function supported(app) {
    const adapter = adapterFor(app);
    return capabilities.filter(([key]) => adapter?.capabilities.includes(key));
  }
  let current = apps.find(a => a.id === 'claude'), tab = '模型', filter = '应用库', query = '';
  let sorting = false, previewLaunch = true, generation = 0, busy = false;
  const call = (app, action, args = {}) => invoke('tools', {tool:app.id, action, ...args});
  const eligible = wire => providers.filter(p => p.enabled && p[wire]);
  function newDraft(wire, node) {
    const p = eligible(wire).find(p => p.id === node);
    const alias = read('turbodesk:router:v1')?.alias;
    const channel = p && session(p).channels.get(wire);
    if (!p) return {wire, node:'auto', model:typeof alias === 'string' ? alias : 'smart'};
    let savedModel = '';
    try { savedModel = localStorage.getItem(`td:model:${p.id}:${wire}`) || ''; } catch {}
    return {wire, node:p.id, model:channel?.model || savedModel || ''};
  }
  function draftFor(app) {
    const adapter = adapterFor(app);
    if (!drafts.has(app.id) || (adapter && drafts.get(app.id).wire !== adapter.wire)) {
      const wire = adapter?.wire || (selected?.anthropic && !selected.openai ? 'anthropic' : 'openai');
      const node = selected?.enabled && selected[wire] ? selected : eligible(wire)[0];
      drafts.set(app.id, node ? newDraft(wire, node.id) : {wire,node:'auto',model:''});
    }
    return drafts.get(app.id);
  }
  function endpoint({node,wire}) {
    return `http://127.0.0.1:8787/${node}/${wire === 'anthropic' ? 'anthropic' : 'v1'}`;
  }
  function summary(app) {
    return supported(app).filter(([key]) => preferences[app.id].includes(key)).map(([,name]) => name).join(' · ');
  }
  const group = (cls, ...children) => {
    const box = el('div', '', cls);
    box.append(...children);
    return box;
  };
  function toggle(label, selected, run, cls = '') {
    const btn = action(label, run, cls);
    btn.setAttribute('aria-pressed', String(selected));
    return btn;
  }
  function image(app) {
    return Object.assign(el('img'), {src:`icons/${app.id}.png`, alt:'', draggable:false});
  }
  function field(tag, label) {
    const item = el(tag);
    item.setAttribute('aria-label', label);
    return item;
  }
  function checkbox(name, checked, change) {
    const input = field('input', name);
    input.type = 'checkbox';
    input.checked = checked;
    input.onchange = () => change(input.checked);
    const label = el('label');
    label.append(input, el('span', name));
    return label;
  }
  function detection(status) {
    if (!status) return '检测中…';
    if (status.error) return '检测失败';
    return status.binary ? '已安装' : '未检测到';
  }
  async function detect(app, epoch) {
    let status;
    try { status = await call(app, 'status'); }
    catch (error) { status = {error:String(error)}; }
    if (epoch === generation) statuses.set(app.id, status);
  }

  function render() {
    const epoch = ++generation;
    const root = document.getElementById('tools');
    const grid = group('td-grid'), info = group('td-info'), dock = group('td-dock');
    const hint = el('small'), filters = group('td-filters');
    const search = field('input','搜索应用');
    search.type = 'search';
    search.value = query;
    search.placeholder = '搜索应用';
    search.oninput = () => { query = search.value; drawGrid(); };
    const sort = action('', () => { sorting = !sorting; drawGrid(); });
    const refresh = action('↻', render, 'td-refresh');
    refresh.title = '重新检测';
    refresh.setAttribute('aria-label', refresh.title);
    root.replaceChildren(group('td-library', group('td-row', el('h2','应用桌面'), filters),
      group('td-row', search, sort, refresh), grid, hint), info, dock);

    function visible(app) {
      return (filter === '应用库' || filter === detection(statuses.get(app.id))) &&
        `${app.name} ${app.id}`.toLowerCase().includes(query.trim().toLowerCase());
    }
    function drawGrid() {
      filters.replaceChildren(...['应用库','已安装','未检测到'].map(name => toggle(name, filter === name, () => {
        filter = name;
        query = search.value = '';
        drawGrid();
      })));
      sort.textContent = sorting ? '完成排序' : '自定义';
      hint.textContent = sorting ? '点击应用将其置顶。排序只保存在本机。' : '单击选择应用，双击已安装的应用启动。绿色圆点表示已安装。';
      const tiles = [];
      const matches = order.map(id=>apps.find(a=>a.id===id)).filter(visible);
      if (matches.length && !matches.includes(current)) {
        current=matches[0]; tab='模型';
      }
      for (const app of matches) {
        const id=app.id, status = statuses.get(id);
        const tile = toggle('', app === current, () => {
          if (sorting) {
            order.splice(order.indexOf(id),1);
            order.unshift(id);
            save();
            drawGrid();
            return;
          }
          current = app;
          tab = '模型';
          // Keep the clicked button mounted so the native double-click still fires.
          for (const other of tiles) other.setAttribute('aria-pressed', String(other === tile));
          drawInfo();
        }, 'td-tile');
        tile.title = `${app.name} · ${detection(status)}`;
        tile.setAttribute('aria-label', tile.title);
        const art = group('td-art', image(app));
        if (sorting || status?.binary) art.append(el('span', sorting ? '↑' : '', sorting ? 'td-pin' : 'td-installed'));
        tile.append(art, el('span',app.name));
        tile.ondblclick = () => {
          if (!sorting && current === app && status?.binary) return launch(app);
        };
        tiles.push(tile);
      }
      grid.replaceChildren(...(tiles.length ? tiles : [el('small',refresh.disabled ? '检测中…' : '未找到匹配的应用。')]));
      drawInfo();
    }

    async function run(work) {
      if (busy) return;
      busy = true;
      drawInfo();
      try { await work(); }
      catch (error) { toast(String(error)); }
      finally {
        busy = false;
        if (epoch === generation) drawInfo();
        else render();
      }
    }
    function launch(app) {
      const status = statuses.get(app.id);
      if (!status?.binary || busy || app!==current || !visible(app) || epoch!==generation) return;
      if (Date.now() - (launchedAt.get(app.id) || 0) < 2500) return toast('刚刚已请求启动，请查看已有窗口。');
      const adapter = adapterFor(app);
      if (adapter && draftFor(app).model.trim()) return configure(app,'applyLaunch');
      return run(async () => {
        const note = adapter ? '尚未选择模型。' : '此应用需手动配置，右侧模型和入口仅供参考。';
        if ((adapter || previewLaunch) && !await ask(`按原配置启动 ${app.name}？`,
          `检测到：${status.binary}\n${note}本次不会更改应用配置或传入模型。`)) return;
        await call(app, 'launch');
        launchedAt.set(app.id,Date.now());
        toast(`已请求按原配置启动 ${app.name}。`);
      });
    }
    function configure(app, operation) {
      return run(async () => {
        const undo = operation === 'restore', start = operation === 'applyLaunch';
        const adapter = adapterFor(app), status = statuses.get(app.id);
        if (!adapter || !status.path) return toast('未检测到可管理的配置，请重新检测。');
        const draft = draftFor(app), {node, model} = draft;
        if (!undo && !model.trim()) return toast('请先输入或选择模型 ID。');
        const nodes = eligible(adapter.wire);
        if (!undo && !nodes.some(p => node === 'auto' || node === p.id)) return toast('节点不可用，请重新选择服务商。');
        if (!undo && (/^sk-|\s/i.test(model.trim()) || providers.some(p => session(p).key && model.includes(session(p).key)))) return toast('请填写模型 ID，不要填写密钥。');
        const args = undo ? {} : {node, model:model.trim(), capabilities:supported(app).map(([key])=>key).filter(key=>preferences[app.id].includes(key))};
        const credential = () => {
          if (!start || !status.handoff) return '';
          if (node === 'auto') return window.TDRouter?.launchToken?.(args.model,adapter.wire) || '';
          const provider = eligible(adapter.wire).find(p=>p.id===node);
          return provider && nodes.includes(provider) ? session(provider).key || '' : '';
        };
        const key = credential();
        if (start && status.handoff && node === 'auto' && !key) return toast('请先启用智能路由，并检查别名和协议。');
        if (start && status.handoff && !key) return toast('请先在接入中心填写或解锁「'+nodes.find(p=>p.id===node).name+'」的 API Key，再启动。');
        if (key && !/^[!-~]{1,8192}$/.test(key)) return toast('请检查接入中心的密钥格式。');
        const preview = await call(app, undo ? 'previewRestore' : start ? 'previewLaunch' : 'preview', args);
        if (!preview?.confirmation) return toast('无法确认配置预览，请重新检测。');
        const warning = undo ? '将覆盖当前受管字段，恢复后移除备份。' :
          `首次应用会备份受管字段。请先关闭应用。${key ? '仅本次向目标 CLI 传递' + (node==='auto'?'本机路由令牌':'所选服务商的密钥') + '，其子进程可能继承。' : '请在启动环境设置 '+adapter.credential+'。'}不会写入密钥。${node === 'auto' ? '统一路由只用本次路由令牌，不要填服务商密钥。' : ''}`;
        const heading = start ? `应用配置并启动 ${app.name}？` : `${undo ? '恢复' : '应用'} ${app.name} 配置？`;
        if (epoch !== generation || current !== app || !visible(app)) return;
        const details = start ? `${status.binary}\n${binding(draft)}\n${summary(app)}\n${credentialHint(app)}\n` : '';
        if (!await ask(heading, `${details}${preview.path}\n${preview.changes}\n备份：${preview.backup}。${warning}${undo ? '' : adapterNote(app)}`)) return;
        if (epoch !== generation || current !== app || !visible(app)) return toast('应用已切换，请重新确认。');
        try {
          if (key !== credential() || statuses.get(app.id)!==status) return toast('节点或凭据已变化，请重新确认。');
          await call(app, operation, {...args, confirmation:preview.confirmation, ...(key ? {launchKey:key} : {})});
          if (start) launchedAt.set(app.id,Date.now());
          toast(start ? '已应用配置并请求启动，请检查客户端显示的模型。' : undo ? '已恢复，请重启应用。' : '已应用，请重启应用。');
        } finally { await detect(app, epoch); }
      });
    }
    function binding(d) {
      const name = d.node === 'auto' ? '统一路由' : eligible(d.wire).find(p => p.id === d.node)?.name || '节点不可用';
      return `${name} / ${d.model.trim() || '未选模型'}`;
    }
    function drawDock() {
      const app = current, adapter = adapterFor(app), status = statuses.get(app.id);
      const d = status && draftFor(app), apply = adapter && d.model.trim();
      const model = el('small',!status ? '检测中…' : apply ? `将应用：${binding(d)}` : '按应用原配置启动');
      model.title = model.textContent;
      const caps = el('small',apply ? summary(app) : '','td-summary');
      caps.setAttribute('aria-live','polite');
      const start = action(apply ? '应用并启动' : app.cli ? '终端启动' : '启动应用', () => launch(app), 'td-start');
      start.disabled = busy || !status?.binary || !!(apply && !status.path);
      dock.replaceChildren(group('td-binding',el('strong',app.name),model), caps,
        adapter ? el('small','启动前需确认') : checkbox('启动前预览', previewLaunch, checked => { previewLaunch = checked; }), start);
    }
    function drawInfo() {
      if (!visible(current)) {
        info.replaceChildren();dock.replaceChildren();
        return;
      }
      const app = current, status = statuses.get(app.id);
      const tabs = group('td-tabs', ...['模型',...Object.keys(guidance)].map(name => toggle(name, tab === name, () => {
        tab = name;
        drawInfo();
      })));
      const state = el('small', detection(status),status?.binary ? 'td-ready' : '');
      state.title = status?.binary || status?.error || '';
      info.replaceChildren(group('td-heading', image(app),group('',el('h2',app.name),state)), tabs);
      if (tab !== '模型') {
        info.append(el('strong',`${tab} · 使用指南`),el('p',guidance[tab]),el('small',`功能以 ${app.name} 的版本为准，TurboDesk 不读取或修改这些设置。`));
      } else {
        modelPanel(app, status);
      }
      if (status?.error) info.append(el('small', status.error, 'td-error'));
      else if (status && !status.binary) info.append(el('small',app.cli ? `请从官方渠道安装 ${app.name}，将 ${app.cli} 加入 PATH 后重新检测。` : '请从官方渠道安装后重新检测。若应用已安装但未识别，请手动打开。'));
      drawDock();
    }

    function credentialHint(app) {
      if (statuses.get(app.id)?.handoff) return '启动前请在接入中心填写或解锁密钥。未解锁时不会打开终端。';
      return app.cli && /Mac/.test(window.navigator?.platform || '') ? '新终端缺少凭据时会提示隐藏输入，留空回车取消启动。已应用的配置仍保留。' : '请在启动环境中设置凭据变量。';
    }
    function adapterNote(app) {
      if (app.id === 'opencode-desktop') return '与 OpenCode CLI 共用配置和备份。请先彻底退出桌面端，并确保桌面应用的启动环境已设置该变量。';
      if (app.id === 'opencode') return '与 OpenCode 桌面端共用配置和备份。';
      if (app.id === 'mimo-cli') return '需使用兼容 OpenCode 配置及环境变量引用的 MiMo 版本。';
      if (app.id === 'grok') return '将默认配置切换为 TurboDesk。仅支持默认的 ~/.grok 目录。';
      if (app.id === 'openclaw') return '已有 OpenClaw 网关需设置同一环境变量并手动重启。';
      if (app.id === 'pi') return 'Pi 仅从 TurboDesk 启动时通过参数选择模型。';
      return '';
    }
    function modelPanel(app, status) {
      if (!status || status.error) return;
      const adapter = adapterFor(app), options = supported(app);
      const d = draftFor(app), nodes = eligible(d.wire);
      const help = el('details'), explanation = el('summary','模型能力 · 当前应用');
      const support = app.id === 'claude' ? '仅对部分 Claude 模型写入 [1m] 后缀。' : '';
      help.append(explanation, ...options.map(([,name,hint]) => el('small',`${name}：${hint}`)),
        el('small',`${support}取消勾选不会自动撤销已有设置。实际支持取决于应用、模型和服务商。`));
      const caps = group('td-caps', ...options.map(([key,name,hint]) => {
        const box = checkbox(name,preferences[app.id].includes(key), checked => {
          const values = new Set(preferences[app.id]);
          if (checked) values.add(key); else values.delete(key);
          preferences[app.id] = [...values];
          save();
          drawDock();
        });
        box.title = hint;
        box.children[0].disabled = busy;
        return box;
      }));
      if (options.length) info.append(group('td-options', help, caps));
      if (!adapter) info.append(el('small','只按应用原配置启动。下方模型和入口仅供手动配置参考，不会传给应用。','td-manual'));
      const option = (name,value) => Object.assign(el('option', name), {value});
      const route = field('select',`${app.name} 路由`);
      route.append(option('统一路由 · auto','auto'), ...nodes.map(p => option(p.name,p.id)));
      const provider = nodes.find(p => p.id === d.node);
      if (d.node !== 'auto' && !provider) route.append(Object.assign(option('节点不可用',d.node),{disabled:true}));
      route.value = d.node;
      route.onchange = () => { drafts.set(app.id, newDraft(d.wire,route.value)); drawInfo(); };
      const wires = field('select','参考协议');
      wires.append(option('OpenAI','openai'),option('Anthropic','anthropic'));
      wires.value = d.wire;
      wires.onchange = () => { drafts.set(app.id, newDraft(wires.value,d.node)); drawInfo(); };
      const protocol = adapter ? el('small',adapter.wire === 'anthropic' ? 'Anthropic' : 'OpenAI') : wires;
      const model = field('input',`${app.name} 模型 ID`);
      model.placeholder = '输入或选择模型 ID';
      model.autocomplete = 'off';
      model.maxLength = 512;
      model.value = d.model;
      model.disabled = route.disabled = wires.disabled = busy;
      const choices = group('td-choices');
      const models = provider ? session(provider).channels.get(d.wire)?.ids || [] : [];
      function drawChoices(filter='') {
        const matches=models.filter(id=>id.toLowerCase().includes(filter.trim().toLowerCase()));
        choices.replaceChildren(...matches.slice(0,500).map(id => {
          const choice = toggle(id, d.model === id, () => {
            model.value = id;
            d.model=id;drawChoices();drawDock();
          });
          choice.title = id;
          choice.disabled = busy;
          return choice;
        }));
      }
      model.oninput = () => { d.model = model.value; drawChoices(model.value); drawDock(); };
      drawChoices();
      const quick = action('快速添加模型', () => window.openProviderForTool(d.wire, result => {
        const node = result.node;
        if ((adapter && adapter.wire !== result.wire) || !['anthropic','openai'].includes(result.wire) ||
            !eligible(result.wire).some(p => p.id === node)) return toast('新节点与当前应用协议不匹配或已停用。');
        drafts.set(app.id,{node, wire:result.wire, model:result.model || ''});
        if (epoch === generation) drawInfo();
      }), 'td-quick');
      quick.disabled = busy || !window.openProviderForTool;
      info.append(group('td-select',group('td-row',route,protocol),model,choices,quick));
      const base = endpoint(d);
      const address = group('td-address',group('td-row',el('code',base),copyButton(base,'复制入口')),
        el('small',d.node === 'auto' ? '先启用统一路由，模型填别名。请用本次路由令牌，重新启用后需更换。' : '仅转发到此节点，请使用节点专用密钥。'));
      if (adapter) {
        address.append(group('td-row',el('code',adapter.credential),copyButton(adapter.credential,'复制变量名')),
          el('small',credentialHint(app)+'请保持 TurboDesk 运行。'+adapterNote(app)));
        if (status?.path) address.append(el('small',`${status.path} · ${status.configured ? '已有设置' : '尚无设置'}${status.backup ? ' · 有备份' : ''}`));
        if (!nodes.length) address.append(el('small',`请先启用支持 ${protocol.textContent} 的节点。`));
        const apply = action('预览配置', () => configure(app,'apply'),'primary');
        apply.disabled = busy || !status?.path || !nodes.length || (d.node !== 'auto' && !provider);
        const restore = action('恢复备份', () => configure(app,'restore'));
        restore.disabled = busy || !status?.backup;
        info.append(group('td-row td-config',restore,apply));
      }
      if (adapter && nodes.length) {
        const extra=el('details','','td-extra');
        extra.append(el('summary','接入地址与配置详情'),address);
        info.append(extra);
      } else info.append(address);
    }
    refresh.disabled = true;
    statuses.clear();
    drawGrid();
    Promise.all(apps.map(app => detect(app,epoch))).then(() => {
      if (epoch !== generation) return;
      refresh.disabled = false;
      drawGrid();
    });
  }
  window.TDTools = {render};
})();
