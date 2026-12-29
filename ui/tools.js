(() => {
  'use strict';
  const apps = [
    ['claude-desktop','Claude 桌面端'], ['chatgpt','ChatGPT'], ['gemini','Gemini 桌面端'],
    ['deepseek-harness','DeepSeek Harness'], ['grok-build','Grok Build'], ['hermes','Hermes 桌面端'],
    ['mimo','MiMo 桌面端'], ['opencode-desktop','OpenCode 桌面端'], ['qoder','Qoder CN'],
    ['workbuddy','WorkBuddy'], ['workbuddy-ai','WorkBuddy AI'], ['grok-bot','Grok Bot'],
    ['claude','Claude Code','anthropic','ANTHROPIC_AUTH_TOKEN'], ['grok','Grok Build CLI'],
    ['mimo-cli','MiMo CLI'], ['openclaw','OpenClaw'], ['opencode','OpenCode'], ['pi','Pi'],
    ['qwen','Qwen Code'], ['codex','Codex CLI','openai','TURBODESK_API_KEY']
  ].map(([id,name,wire,credential], index) => ({id,name,wire,credential,cli:index >= 12 ? id.replace(/-cli$/, '') : null}));
  const capabilities = [
    ['image','Image','允许图片输入，不代表图片生成。此项只记录偏好。'],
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
  const drafts = new Map(), statuses = new Map();
  let current = apps.find(a => a.id === 'claude'), tab = '模型', filter = '应用库', query = '';
  let sorting = false, previewLaunch = true, generation = 0, busy = false;
  const call = (app, action, args = {}) => invoke('tools', {tool:app.id, action, ...args});
  const eligible = wire => providers.filter(p => p.enabled && p[wire]);
  function newDraft(wire, node) {
    const p = eligible(wire).find(p => p.id === node);
    const alias = read('turbodesk:router:v1')?.alias;
    const channel = p && session(p).channels.get(wire);
    return p ? {wire, node:p.id, model:channel?.model || channel?.ids?.[0] || ''} :
      {wire, node:'auto', model:typeof alias === 'string' ? alias : 'smart'};
  }
  function draftFor(app) {
    if (!drafts.has(app.id)) {
      const wire = app.wire || (selected?.anthropic && !selected.openai ? 'anthropic' : 'openai');
      drafts.set(app.id, newDraft(wire, selected?.id));
    }
    return drafts.get(app.id);
  }
  function endpoint({node,wire}) {
    return `http://127.0.0.1:8787/${node}/${wire === 'anthropic' ? 'anthropic' : 'v1'}`;
  }
  function summary(app) {
    return capabilities.filter(([key]) => preferences[app.id].includes(key)).map(([,name]) => name).join(' · ') || '未选扩展能力';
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

    function drawGrid() {
      filters.replaceChildren(...['应用库','已安装','未检测到'].map(name => toggle(name, filter === name, () => {
        filter = name;
        query = search.value = '';
        if (filter !== '应用库' && filter !== detection(statuses.get(current.id))) {
          const first = order.find(id => filter === detection(statuses.get(id)));
          if (first) {
            current = apps.find(app => app.id === first);
            tab = '模型';
            drawInfo();
          }
        }
        drawGrid();
      })));
      sort.textContent = sorting ? '完成排序' : '自定义';
      hint.textContent = sorting ? '点击应用将其置顶。排序只保存在本机。' : '单击选择应用，双击已安装的应用启动。绿色圆点表示已安装。';
      const tiles = [];
      for (const id of order) {
        const app = apps.find(a => a.id === id), status = statuses.get(id);
        if (filter !== '应用库' && filter !== detection(status)) continue;
        if (!`${app.name} ${id}`.toLowerCase().includes(query.trim().toLowerCase())) continue;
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
      if (!status?.binary) return;
      return run(async () => {
        const d = draftFor(app);
        const note = app.wire ? '只有已确认应用的配置才会写入默认文件。请核对终端凭据和环境变量。' : '请在应用内手动配置，部分应用不支持自定义入口。';
        if (previewLaunch && !await ask(`启动 ${app.name}？`,
          `检测到：${status.binary}\n本机偏好：${binding(d)}\n参考入口：${endpoint(d)}\n能力偏好：${summary(app)}\n启动只使用应用现有配置，不传入模型或能力。${note}实际支持取决于应用、模型和服务商。`)) return;
        await call(app, 'launch');
        toast(`已请求启动 ${app.name}，请在${app.cli ? '终端' : '应用'}查看结果。`);
      });
    }
    function configure(app, undo) {
      return run(async () => {
        const {node, model} = draftFor(app);
        if (!undo && !model.trim()) return toast('请先输入或选择模型 ID。');
        const args = undo ? {} : {node, model:model.trim(), capabilities:[...preferences[app.id]]};
        const preview = await call(app, undo ? 'previewRestore' : 'preview', args);
        const warning = undo ? '将覆盖当前受管字段，恢复后移除备份。' :
          `首次应用仅备份受管字段。请关闭 CLI，在终端设置专用 ${app.credential}，检查登录状态和自定义目录。不会写入密钥。${node === 'auto' ? '统一路由只用本次路由令牌，不要填服务商密钥。' : ''}`;
        if (!await ask(`${undo ? '恢复' : '应用'} ${app.name} 配置？`, `${preview.path}\n${preview.changes}\n备份：${preview.backup}。${warning}`)) return;
        await call(app, undo ? 'restore' : 'apply', {...args, confirmation:preview.confirmation});
        toast(undo ? '已恢复，请重启 CLI。' : '已应用，请重启 CLI。');
        await detect(app, epoch);
      });
    }
    function binding(d) {
      const name = d.node === 'auto' ? '统一路由' : eligible(d.wire).find(p => p.id === d.node)?.name || '节点不可用';
      return `${name} / ${d.model.trim() || '未选模型'}`;
    }
    function drawDock() {
      const app = current, d = draftFor(app);
      const model = el('small',`偏好：${binding(d)}`);
      model.title = model.textContent;
      const caps = el('small',summary(app),'td-summary');
      caps.setAttribute('aria-live','polite');
      const start = action(app.cli ? '终端启动' : '启动应用', () => launch(app), 'td-start');
      start.disabled = busy || !statuses.get(app.id)?.binary;
      dock.replaceChildren(group('td-binding',el('strong',app.name),model), caps,
        checkbox('启动前预览', previewLaunch, checked => { previewLaunch = checked; }), start);
    }
    function drawInfo() {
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

    function modelPanel(app, status) {
      const d = draftFor(app), nodes = eligible(d.wire);
      const help = el('details'), explanation = el('summary','模型能力 · 当前应用');
      const support = app.id === 'claude' ? '仅对部分 Claude 模型写入 [1m] 后缀，不修改搜索权限。' :
        app.id === 'codex' ? '可请求写入上下文和联网搜索配置，不覆盖冲突项。' : '此应用需手动配置。';
      help.append(explanation, ...capabilities.map(([,name,hint]) => el('small',`${name}：${hint}`)),
        el('small',`${support}取消勾选不会自动撤销已有设置。实际支持取决于应用、模型和服务商。`));
      const caps = group('td-caps', ...capabilities.map(([key,name,hint]) => {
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
      info.append(group('td-options', help, caps));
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
      const protocol = app.wire ? el('small',app.wire === 'anthropic' ? 'Messages' : 'Responses') : wires;
      const model = field('input',`${app.name} 模型 ID`);
      model.placeholder = '输入或选择模型 ID';
      model.autocomplete = 'off';
      model.maxLength = 512;
      model.value = d.model;
      model.disabled = route.disabled = wires.disabled = busy;
      const choices = group('td-choices');
      const models = provider ? session(provider).channels.get(d.wire)?.ids || [] : [];
      const suggestions = el('datalist');
      suggestions.id = 'td-models';
      model.setAttribute('list',suggestions.id);
      suggestions.append(...models.slice(0,500).map(id => option('',id)));
      function drawChoices() {
        choices.replaceChildren(...models.slice(0,5).map(id => {
          const choice = toggle(id, d.model === id, () => {
            model.value = id;
            model.oninput();
          });
          choice.title = id;
          choice.disabled = busy;
          return choice;
        }));
      }
      model.oninput = () => { d.model = model.value; drawChoices(); drawDock(); };
      drawChoices();
      const quick = action('快速添加模型', () => window.openProviderForTool(d.wire, result => {
        const node = result.node;
        if ((app.wire && app.wire !== result.wire) || !['anthropic','openai'].includes(result.wire) ||
            !eligible(result.wire).some(p => p.id === node)) return toast('新节点与当前应用协议不匹配或已停用。');
        drafts.set(app.id,{node, wire:result.wire, model:result.model || ''});
        if (epoch === generation) drawInfo();
      }), 'td-quick');
      quick.disabled = busy || !window.openProviderForTool;
      info.append(group('td-select',group('td-row',route,protocol),model,suggestions,choices,quick));
      const base = endpoint(d);
      const address = group('td-address',group('td-row',el('code',base),copyButton(base,'复制入口')),
        el('small',d.node === 'auto' ? '先启用统一路由，模型填别名。请用本次路由令牌，重新启用后需更换。' : '仅转发到此节点，请使用节点专用密钥。'));
      if (app.wire) {
        address.append(group('td-row',el('code',app.credential),copyButton(app.credential,'复制变量名')),
          el('small','仅在确认配置预览后写入支持的设置。请自行在终端设置凭据，保持 TurboDesk 运行。'));
        if (status?.path) address.append(el('small',`${status.path} · ${status.configured ? '已有设置' : '尚无设置'}${status.backup ? ' · 有备份' : ''}`));
        if (!nodes.length) address.append(el('small',`请先启用支持 ${app.wire === 'anthropic' ? 'Anthropic' : 'OpenAI Responses'} 的节点。`));
        const apply = action('预览配置', () => configure(app,false),'primary');
        apply.disabled = busy || !status?.path || !nodes.length || (d.node !== 'auto' && !provider);
        const restore = action('恢复备份', () => configure(app,true));
        restore.disabled = busy || !status?.backup;
        info.append(group('td-row td-config',restore,apply));
      } else {
        info.append(el('small','仅记录偏好，启动不会传入模型或能力。如应用允许自定义入口，请手动配置。'));
      }
      info.append(address);
    }
    refresh.disabled = true;
    statuses.clear();
    drawGrid();
    drawInfo();
    Promise.all(apps.map(app => detect(app,epoch))).then(() => {
      if (epoch !== generation) return;
      refresh.disabled = false;
      drawGrid();
      drawInfo();
    });
  }
  window.TDTools = {render};
})();
