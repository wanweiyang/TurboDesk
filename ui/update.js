'use strict';
(() => {
  const preference = 'turbodesk:auto-update-check';
  let initialized = false;
  async function init() {
    const root = document.getElementById('updates');
    if (!root || initialized) return;
    initialized = true;
    const heading = el('h2', '应用更新');
    const status = el('small', '正在读取版本信息…');
    status.setAttribute('role', 'status');
    const auto = el('input');
    auto.type = 'checkbox';
    auto.disabled = true;
    const label = el('label', '', 'row');
    label.append(auto, el('span', '启动时及每 24 小时自动检查（仅检查，不下载）'));
    const manual = action('检查更新', () => check(false));
    manual.disabled = true;
    const install = action('下载并打开安装包', upgrade, 'primary');
    install.hidden = true;
    const releases = action('GitHub 发布页', async () => {
      try { await invoke('update_releases'); }
      catch (err) { toast(String(err)); }
    });
    const buttons = el('div', '', 'row');
    buttons.append(manual, install, releases);
    root.replaceChildren(heading, label, status, buttons, el('small', '手动查看发布页需有私有仓库访问权限。请仅使用可信发布者提供的安装包。'));
    let current, candidate, timer;
    async function check(background) {
      if (manual.disabled) return;
      manual.disabled = true;
      candidate = null;
      install.hidden = true;
      status.textContent = '正在检查并验证更新清单…';
      try {
        const result = await invoke('update_check');
        if (result.available) {
          candidate = result;
          install.hidden = false;
          status.textContent = `发现新版本 ${result.version} · ${(result.size / 1048576).toFixed(1)} MB · 清单签名已验证`;
          if (background) toast(`TurboDesk ${result.version} 可用，请在设置中确认更新。`);
        } else status.textContent = '已检查，当前没有更新版本。';
      } catch (err) { status.textContent = String(err); }
      finally { manual.disabled = false; }
    }
    async function upgrade() {
      if (!candidate || manual.disabled) return;
      manual.disabled = install.disabled = true;
      const {version, sha256} = candidate;
      try {
        if (!await ask(`更新 TurboDesk ${current} → ${version}？`, '确认后下载并校验安装包，再交由系统打开。请保存工作，按系统提示完成安装；不会自动退出。')) return;
        status.textContent = '正在下载并校验安装包…';
        await invoke('update_install', {version, sha256});
        status.textContent = '已请求系统打开已验证的安装包，请按系统提示完成安装。';
        install.hidden = true;
      } catch (err) {
        status.textContent = String(err);
        install.hidden = true;
      } finally { manual.disabled = install.disabled = false; }
    }
    function schedule() {
      clearInterval(timer);
      if (!auto.checked) return;
      timer = setInterval(() => check(true), 86400000);
      return check(true);
    }
    try {
      const info = await invoke('update_status');
      current = info.current;
      heading.textContent = `应用更新 · TurboDesk ${current}`;
      if (!info.configured) {
        status.textContent = `${info.reason} 自动检查和应用内升级不可用。`;
        return;
      }
      status.textContent = '可手动检查，或启用自动检查。';
      manual.disabled = false;
      auto.checked = localStorage.getItem(preference) === '1';
      auto.disabled = false;
      auto.onchange = () => {
        try { localStorage.setItem(preference, auto.checked ? '1' : '0'); }
        catch { auto.checked = false; toast('无法保存偏好，已暂停本次自动检查。'); }
        return schedule();
      };
      return schedule();
    } catch (err) { status.textContent = String(err); }
  }
  window.TDUpdate = {init};
})();
