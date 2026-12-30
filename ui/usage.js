(() => {
  'use strict';
  const protocols = {chat:'Chat Completions', responses:'Responses', messages:'Anthropic Messages'};
  const labels = {date:'日期', provider:'服务商', model:'模型', protocol:'协议', requests:'请求', failures:'失败', reported:'已上报', input:'输入', output:'输出', cached:'缓存读取', cache_write:'缓存写入'};
  const fields = Object.keys(labels);
  const number = n => n.toLocaleString('zh-CN');
  let generation = 0;
  const filters = {period:'7', provider:'', model:'', protocol:''};

  function cutoff(days) {
    if (!days) return '';
    const date = new Date();
    date.setDate(date.getDate() - Number(days) + 1);
    return [date.getFullYear(),date.getMonth() + 1,date.getDate()].map(n => String(n).padStart(2,'0')).join('-');
  }

  function select(label,key,entries,update) {
    const group = el('label',label), input = el('select');
    if (!entries.some(([value]) => value === filters[key])) filters[key] = '';
    for (const [value,name] of entries) {
      const option = el('option',name);
      option.value = value;
      input.append(option);
    }
    input.value = filters[key];
    input.onchange = () => { filters[key] = input.value; update(); };
    group.append(input);
    return group;
  }

  async function exportRows(rows) {
    const quote = value => `"${String(value).replace(/^[=+@-]/,"'$&").replaceAll('"','""')}"`;
    const lines = [fields.map(key => labels[key]).join(','),...rows.map(row => fields.map(key => quote(row[key])).join(','))];
    try {
      const path = await window.exportText(`usage-${cutoff('1')}.csv`, '\uFEFF' + lines.join('\r\n'));
      if (path) toast(`已导出至 ${path}`);
    } catch { toast('用量导出失败，请检查保存位置'); }
  }

  function plot(rows) {
    const daily=new Map();
    for(const r of rows)daily.set(r.date,(daily.get(r.date)||0)+r.input+r.output);
    const points=[...daily].sort(([a],[b])=>a.localeCompare(b)).slice(-30);
    const chart=el('div','','usage-plot');
    if(!points.length)return chart;
    const peak=Math.max(...points.map(x=>x[1]));
    const bars=el('div','','daily-bars');
    for(const [day,total] of points){
      const bar=el('div','','daily-bar');
      bar.title=`${day} · ${number(total)} Token`;
      const fill=el('div');fill.style.height=`${peak?100*total/peak:0}%`;
      bar.append(fill);bars.append(bar);
    }
    const legend=el('div','','row between');
    legend.append(el('small',points[0][0]),el('small',`最近 ${points.length} 个有记录的日期 · 峰值 ${number(peak)} tok`),el('small',points.at(-1)[0]));
    chart.append(el('h3','每日 Token 用量'),bars,legend);
    return chart;
  }
  function display(root, data) {
    const names = new Map(providers.map(p => [p.id,p.name]));
    const describe = {
      provider:id => names.get(id) && names.get(id) !== id ? `${names.get(id)} · ${id}` : id,
      model:id => id === 'unknown' ? '未知模型' : id,
      protocol:id => protocols[id] || id
    };
    const heading = el('div','','row wrap'), controls = el('div','','grid');
    const summary = el('div','','grid'), details = el('div','','card');
    const save = action('导出 CSV',null,'primary');
    heading.append(action('刷新',render,'push'),save);
    controls.append(select('时间范围','period',[['1','今天'],['7','近 7 天'],['30','近 30 天'],['','全部日期']],update));
    for (const key of Object.keys(describe)) {
      const choices = [...new Set(data.rows.map(row => row[key]))].sort().map(id => [id,describe[key](id)]);
      controls.append(select(labels[key],key,[['',`全部${labels[key]}`],...choices],update));
    }
    root.replaceChildren(heading);
    if (!data.durable) root.append(el('p','无法保存本地统计，部分记录可能在重启后丢失。','error'));
    root.append(controls,summary,details,el('small','按本地请求日期统计，最多保留 2,048 组记录。仅计入服务商返回的 Token，不估算未上报的用量。输入已包含缓存读取和写入。'));
    update();

    function update() {
      const since = cutoff(filters.period);
      const rows = data.rows.filter(row => row.date >= since && Object.keys(describe).every(key => !filters[key] || row[key] === filters[key]));
      save.disabled = !rows.length;
      save.onclick = () => exportRows(rows);
      const sum = key => rows.reduce((n,row) => n + row[key],0);
      const input = sum('input'), output = sum('output');
      summary.replaceChildren();
      summary.hidden=!rows.length;
      if (!rows.length) {
        details.replaceChildren(el('small',data.rows.length ? '当前筛选条件下暂无记录。' : '暂无用量记录。通过网关发起对话后，点击刷新查看。'));
        return;
      }
      for (const [name,count,hint] of [
        ['总 Token',input + output,`输入 ${number(input)} · 输出 ${number(output)}`],
        ['请求次数',sum('requests'),`失败 ${number(sum('failures'))} · 已上报用量 ${number(sum('reported'))}`],
        ['缓存读取 Token',sum('cached'),`缓存写入 ${number(sum('cache_write'))}`]
      ]) {
        const card = el('div','','card');
        card.append(el('small',name),el('h2',number(count)),el('small',hint));
        summary.append(card);
      }
      details.replaceChildren(plot(rows),el('h3',`每日明细 · ${rows.length} 组`));
      const grid = el('div','','grid');
      details.append(grid);
      let index = 0;
      const more = action('显示更多',append);
      function append() {
        for (const row of rows.slice(index,index + 24)) {
          const card = el('div','','proxy-route');
          card.append(el('small',`${row.date} · ${describe.provider(row.provider)}`),el('code',describe.model(row.model)),el('small',describe.protocol(row.protocol)),
            el('p',`输入 ${number(row.input)} · 输出 ${number(row.output)}`),
            el('small',`缓存读取 ${number(row.cached)} · 写入 ${number(row.cache_write)}`),
            el('small',`请求 ${number(row.requests)} · 失败 ${number(row.failures)} · 已上报 ${number(row.reported)}`));
          grid.append(card);
        }
        index += 24;
        more.hidden = index >= rows.length;
      }
      append();
      details.append(more);
    }
  }

  async function render() {
    const root = document.getElementById('usage'), id = ++generation;
    root.replaceChildren(el('small','正在读取本地用量…'));
    try {
      const data = await invoke('usage');
      if (id === generation) display(root,data);
    } catch (error) {
      const message=String(error).includes('更新本机独立网关')?'用量统计需要 1.3.0 网关。当前网关仍可用于实时监控，请在空闲时升级。':'无法读取用量，请确认网关正在运行。';
      if (id === generation) root.replaceChildren(el('p',message,'error'),action('重试',render));
    }
  }
  window.TDUsage = {render};
})();
