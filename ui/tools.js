(() => {
  'use strict';
  function row(...children) {
    const box = el('div', '', 'row wrap');
    box.append(...children);
    return box;
  }

  function routerAlias() {
    try {
      const alias = JSON.parse(localStorage.getItem('turbodesk:router:v1'))?.alias;
      if (typeof alias === 'string') return alias;
    } catch { /* Router defaults to smart when no saved draft exists. */ }
    return 'smart';
  }

  function toolCard(tool, name, wire, credential) {
    const card = el('article', '', 'card');
    const badge = el('span', '检测中…', 'tag');
    const path = el('small'), message = el('small');
    message.setAttribute('role', 'status');
    const node = el('select'), model = el('input'), suggestions = el('datalist');
    node.setAttribute('aria-label', `${name} 路由`);
    model.setAttribute('aria-label', `${name} 模型 ID`);
    model.placeholder = '输入或选择模型 ID';
    model.autocomplete = 'off';
    suggestions.id = `${tool}-suggestions`;
    model.setAttribute('list', suggestions.id);
    const eligible = providers.filter(p => p.enabled && p[wire]);
    const option = (label, id) => Object.assign(el('option', label), {value:id});
    node.append(option('auto · 统一路由', 'auto'), ...eligible.map(p => option(p.name, p.id)));
    node.value = eligible.find(p => p.id === selected?.id)?.id || 'auto';
    const route = el('div', '', 'proxy-route');
    function updateRoute() {
      const all = node.value === 'auto';
      const channels = eligible.filter(p => p.id === node.value).map(p => session(p).channels.get(wire));
      const ids = new Set(all ? [routerAlias()] : channels.flatMap(c => c?.ids || []));
      suggestions.replaceChildren(...Array.from(ids).slice(0, 500).map(id => option('', id)));
      model.value = all ? routerAlias() : channels.find(c => c?.model)?.model || '';
      const base = `http://127.0.0.1:8787/${node.value}/${wire === 'anthropic' ? 'anthropic' : 'v1'}`;
      route.replaceChildren(row(el('code', base), copyButton(base, '复制入口')),
        el('small', all ? '请先启用统一路由，模型填路由别名。环境变量只填本次路由令牌，不要填服务商密钥。重新启用后需更新令牌。' : `仅转发到 ${node.value}，请使用此节点的专用密钥。`));
    }
    node.onchange = updateRoute;
    updateRoute();
    const call = (action, args = {}) => invoke('tools', {tool, action, ...args});
    let status, busy = false;
    const launch = action('终端启动', () => run(async () => {
      await call('launch');
      toast('已请求启动，请在终端查看结果。');
    }));
    const apply = action('预览配置', () => configure(false), 'primary');
    const restore = action('恢复备份', () => configure(true));
    const refresh = action('重新检测', () => run(detect), 'plain');
    function controls() {
      launch.disabled = busy || !status?.binary;
      apply.disabled = busy || !status || !eligible.length;
      restore.disabled = busy || !status?.backup;
      refresh.disabled = node.disabled = model.disabled = busy;
    }
    async function run(work) {
      if (busy) return;
      busy = true;
      controls();
      message.textContent = '';
      try { await work(); }
      catch (error) { message.textContent = String(error); }
      finally { busy = false; controls(); }
    }
    async function detect() {
      status = null;
      badge.textContent = '检测中…';
      try { status = await call('status'); }
      catch (e) { badge.textContent = '检测失败'; throw e; }
      badge.textContent = status.binary ? '已安装' : '未检测到';
      path.textContent = `${status.path} · ${status.configured ? '已有设置' : '尚无设置'}${status.backup ? ' · 有备份' : ''}`;
      message.textContent = status.binary || `请安装 ${name} 并将 ${tool} 添加至 PATH，然后重启 TurboDesk。`;
    }
    function configure(undo) {
      return run(async () => {
        const args = undo ? {} : {node:node.value, model:model.value.trim()};
        const preview = await call(undo ? 'previewRestore' : 'preview', args);
        const warning = undo ? '将覆盖当前受管字段，恢复后移除备份。' :
          `首次应用仅备份受管字段。请确认已在终端设置专用 ${credential}，没有旧凭据或登录态冲突。${args.node === 'auto' ? '统一路由只用本次路由令牌，不要填服务商密钥。' : ''}`;
        if (!await ask(`${undo ? '恢复' : '应用'} ${name} 配置？`, `${preview.path} · ${preview.changes} 备份：${preview.backup}。${warning}`)) return;
        await call(undo ? 'restore' : 'apply', {...args, confirmation:preview.confirmation});
        toast(undo ? '已恢复，请重启 CLI。' : '已应用，请重启 CLI。');
        await detect();
      });
    }
    card.append(row(el('h3', name), badge, el('span', wire === 'anthropic' ? 'Messages' : 'Responses', 'tag'), el('span', '', 'push'), refresh, launch),
      path, message, row(el('label', '路由'), node, el('label', '模型'), model, suggestions), route,
      row(el('small', `终端环境变量：${credential}`), copyButton(credential, '复制变量名'), el('span', '', 'push'), restore, apply));
    if (!eligible.length) card.append(el('small', `请先启用支持 ${wire === 'anthropic' ? 'Anthropic' : 'OpenAI Responses'} 的节点。`));
    run(detect);
    return card;
  }

  function render() {
    document.getElementById('tools').replaceChildren(el('h2', '编码工具'),
      el('small', '使用默认用户配置。请先关闭 CLI，在终端自行设置专用凭据；不会从密钥库写入密钥。保持 TurboDesk 运行，并检查自定义配置目录、登录状态和环境变量是否覆盖设置。'),
      toolCard('claude', 'Claude Code', 'anthropic', 'ANTHROPIC_AUTH_TOKEN'),
      toolCard('codex', 'Codex CLI', 'openai', 'TURBODESK_API_KEY'));
  }
  window.TDTools = {render};
})();
