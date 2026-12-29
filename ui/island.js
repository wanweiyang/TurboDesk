(() => {
  'use strict';
  const invoke = action => window.__TAURI__.core.invoke('island', {action});
  const $ = id => document.getElementById(id);
  function render(name, stats) {
    $('node').textContent = name;
    document.querySelector('main').title = `${name} · 最近完成的流式请求 · 拖动移动`;
    $('ttft').textContent = stats?.ttft > 0 ? Math.round(stats.ttft) : '—';
    $('rate').textContent = stats?.rate > 0 ? stats.rate.toFixed(1) : '—';
  }
  async function refresh() {
    try {
      if (!document.hidden) {
        const stats = await invoke('read');
        render(stats?.node || '未选择', stats);
      }
    } catch { render('网关离线'); }
    setTimeout(refresh, 2000);
  }
  $('hide').onclick = () => invoke('hide').catch(() => render('隐藏失败'));
  window.addEventListener('keydown', e => { if (e.key === 'Escape') $('hide').click(); });
  refresh();
})();
