'use strict';
(() => {
  const topic = 'turbodesk:extensions:1', starsKey='turbodesk:stars:1';
  const bundled = [
    {name:'编程助手',prompt:'请作为工程师分析我的问题，给出可执行的修复步骤、修改示例和验证方法。\n\n{{input}}'},
    {name:'网关诊断',prompt:'帮助我排查本地 AI 代理故障。分清网络、协议、鉴权与模型权限问题。不要索取密钥，不建议关闭证书验证。以下为我选择提供的信息：\n{{input}}'},
    {name:'要点整理',prompt:'请整理下面的内容，区分已确认事实、待确认事项及接下来的行动。\n\n{{input}}'},
    {name:'中英翻译',prompt:'将中文翻译为英文、英文翻译为中文，保留所有代码和专有名词。只输出译文。\n\n{{input}}'}
  ];
  function load(key){try{const value=JSON.parse(localStorage.getItem(key));return Array.isArray(value)?value:[];}catch{return [];}}
  function persist(key,list){try{localStorage.setItem(key,JSON.stringify(list));return true;}catch{toast('无法保存本地偏好');return false;}}
  function row(...items){const r=el('div','','row wrap');r.append(...items);return r;}
  function secret(text){return /\bsk-[a-z0-9_-]{12,}|\bbearer\s+\S{8,}/i.test(text)||Array.from(sessions.values()).some(s=>s.key&&text.includes(s.key));}
  function plugin(value){
    if(!value||value.schema!=='turbodesk.prompt.1'||Object.keys(value).some(k=>!['schema','name','prompt'].includes(k))||
      typeof value.name!=='string'||!value.name.trim()||value.name.length>52||typeof value.prompt!=='string'||value.prompt.length>10000||
      !value.prompt.includes('{{input}}')||secret(value.name+value.prompt))throw Error();
    return {schema:value.schema,name:value.name.trim(),prompt:value.prompt};
  }
  let plugins=[];
  for(const item of load(topic).slice(0,32)){try{plugins.push(plugin(item));}catch{ /* Skip invalid local records. */ }}
  let favorites=new Set(load(starsKey).filter(s=>typeof s==='string').slice(0,300));
  let query='',starsOnly=false,scanning=false,epoch=0,summary='';
  let instruction='',assistantDraft='',assistantContext='',assistantReply='',assistantRun;
  const identity=(p,wire,model)=>JSON.stringify([p.id,wire,model]);
  function use(p,wire,model){
    if(blocked()||!providers.includes(p)||!p.enabled||!p[wire])return;
    selected=p;session().wire=wire;
    selectModel(model);
  }
  function catalog(){
    const box=$('unified'),pool=[];
    for(const p of providers.filter(p=>p.enabled))for(const wire of wires.filter(w=>p[w])){
      const c=session(p).channels.get(wire);
      const models=new Set(c?.ids||[]);
      if(c?.model)models.add(c.model);
      for(const entry of favorites){try{const [id,w,m]=JSON.parse(entry);if(id===p.id&&w===wire&&typeof m==='string')models.add(m);}catch{}}
      for(const model of models)pool.push({p,wire,model,star:favorites.has(identity(p,wire,model))});
    }
    pool.sort((a,b)=>Number(b.star)-Number(a.star)||a.model.localeCompare(b.model));
    const filter=el('input'),list=el('div','','unified-list'),count=el('small');
    filter.type='search';filter.placeholder='跨服务商搜索名称、协议、模型 ID';filter.value=query;
    const all=action(scanning?'读取中…':'查询全部已解锁节点',scan,'primary');all.disabled=scanning||blocked();
    const fav=action(starsOnly?'显示全部':'只看收藏',()=>{starsOnly=!starsOnly;catalog()});
    const draw=()=>{
      const matches=pool.filter(({p,wire,model,star})=>(!starsOnly||star)&&[p.name,wire,model].join(' ').toLowerCase().includes(query.toLowerCase()));
      count.textContent=`${matches.length} 条模型线路 · ${summary||'聚合已查目录和收藏，收藏不代表已验证可调用'}`;
      list.replaceChildren();let offset=0;
      const more=()=>{
        for(const {p,wire,model,star} of matches.slice(offset,offset+60)){
          const label=action(star?'★':'☆',()=>{
            const k=identity(p,wire,model),next=new Set(favorites);
            if(star)next.delete(k);else if(next.size>=300||secret(model))return toast('模型 ID 不适合保存或已达到收藏上限');else next.add(k);
            if(persist(starsKey,[...next])){favorites=next;catalog();}
          },'plain');label.title=star?'取消收藏':'收藏模型';
          const line=row(label,el('code',model),el('span',`${p.name} · ${wire}`,'tag'),action('对话',()=>use(p,wire,model)));
          line.className+=' unified-row';list.append(line);
        }
        offset+=60;if(offset<matches.length){const btn=action('更多结果',()=>{btn.remove();more();});list.append(btn);}
      };more();
    };
    filter.oninput=()=>{query=filter.value.trim();draw();};
    box.replaceChildren(row(el('h3','统一目录'),el('span','','push'),fav,all),filter,count,list);draw();
  }
  async function scan(){
    if(scanning||blocked())return;
    const jobs=[];
    for(const p of providers)if(p.enabled&&validKey(session(p).key))for(const wire of wires)if(p[wire])jobs.push([p,wire]);
    if(!jobs.length)return toast('请先填写或解锁至少一个节点的密钥');
    const run=++epoch;scanning=true;summary='正在查询…';catalog();let ok=0,failed=0;
    const worker=async()=>{
      while(jobs.length&&epoch===run){
        const [p,wire]=jobs.shift();if(!providers.includes(p))continue;
        const s=session(p),key=s.key;if(!key)continue;
        const c=s.channels.get(wire)||{model:'',manual:'',search:'',limit:60,threads:new Map()};
        if(c.loading)continue;
        s.channels.set(wire,c);c.loading=true;
        try{
          const ids=await invoke('models',{node:p.id,anthropic:wire==='anthropic',key});
          if(epoch!==run||sessions.get(p.id)!==s||s.key!==key||s.channels.get(wire)!==c)continue;
          if(!Array.isArray(ids)||ids.some(id=>typeof id!=='string'||id.includes(key)))throw Error();
          c.ids=[...new Set(ids)].sort();c.error='';ok++;
        }catch{c.ids=[];c.error='目录查询失败，可手动填写模型 ID。';failed++;}
        finally{c.loading=false;}
      }
    };
    await Promise.all([worker(),worker(),worker()]);
    if(run!==epoch)return;
    scanning=false;summary=`${ok} 个目录成功，${failed} 个失败`;
    if(page==='models'&&selected)renderModels();
  }
  function importFile(accept,limit,callback){
    const input=el('input');input.type='file';input.accept=accept;
    input.onchange=async()=>{
      const file=input.files?.[0];if(!file)return;
      try{if(file.size>limit)throw Error();await callback(JSON.parse(await file.text()));}
      catch{toast('文件不符合要求，或操作失败。请检查格式和配置版本。');}
    };input.click();
  }
  function savePlugin(p){
    if(plugins.length>=32||[...bundled,...plugins].some(x=>x.name===p.name))return toast('名称重复或已达 32 个插件上限');
    if(persist(topic,[...plugins,p])){plugins.push(p);render();}
  }
  function render(){
    const context=selected?JSON.stringify([selected.id,session().wire,channel().model]):'';
    if(assistantContext!==context){assistantDraft=assistantReply='';assistantContext=context;}
    const box=el('article','','card'),picker=el('select'),input=el('textarea'),preview=el('div','','proxy-route');
    const options=[...bundled,...plugins];
    if(!options.some(x=>x.name===instruction))instruction=options[0].name;
    options.forEach(p=>{const o=el('option',p.name);o.value=p.name;picker.append(o);});picker.value=instruction;
    input.placeholder='输入待处理内容，或把对话草稿带入这里';input.value=assistantDraft;
    const active=()=>options.find(x=>x.name===instruction);
    const generate=()=>active().prompt.replaceAll('{{input}}',()=>assistantDraft);
    const draw=()=>{preview.textContent=generate();};
    input.oninput=()=>{assistantDraft=input.value;draw();};picker.onchange=()=>{instruction=picker.value;draw();};
    const prepare=action('写入对话草稿',async()=>{
      if(blocked())return toast('请等待当前操作完成');
      if(!selected?.enabled||!channel().model||!session().key)return toast('请先在接入中心的模型目录选择可用模型');
      if(!assistantDraft.trim())return toast('请填写待处理内容');
      if(thread().draft && thread().draft!==assistantDraft && !await ask('覆盖原草稿？','此前未发送的草稿将被替换。'))return;
      thread().draft=generate();assistantDraft='';navigate('chat');$('draft').focus();
    },'primary');
    const output=el('div','','message assistant'),answer=el('div'),note=el('small');
    const show=()=>{output.hidden=!assistantReply;if(assistantReply){window.TDHistory.markdown(answer,assistantReply);output.replaceChildren(copyButton(assistantReply),answer);}};
    const run=action('询问助手',async()=>{
      if(assistantRun||blocked())return toast('请等待当前操作完成');
      if(!selected?.enabled||!channel().model||!session().key)return toast('请先选择已解锁的模型');
      if(!assistantDraft.trim()||secret(generate()))return toast('请输入内容，不要发送密钥。');
      const text=generate(),model=channel().model,args=requestArgs();
      if(!await ask('发送给所选模型？',`仅发送上方预览至 ${selected.name} · ${model}，不附带历史或日志，可能计费。`))return;
      if(blocked()||context!==assistantContext||args.key!==session().key)return;
      const job=assistantRun={context};assistantReply='';output.hidden=false;answer.textContent='';output.replaceChildren(answer);
      run.disabled=picker.disabled=input.disabled=true;stop.hidden=false;note.textContent='正在回答…';renderRail();
      try{
        const onText=new Channel();onText.onmessage=chunk=>{if(job===assistantRun&&!job.cancelled&&typeof chunk==='string'){assistantReply+=chunk;answer.textContent=assistantReply;}};
        await invoke('chat',{...args,model,messages:[{role:'user',content:text}],onText});
        note.textContent='回答完成';
      }catch{note.textContent=job.cancelled?'已停止':'助手连接失败或回复中断';}
      finally{
        if(job===assistantRun){assistantRun=null;stop.hidden=true;run.disabled=picker.disabled=input.disabled=false;show();renderRail();if(page==='chat')chatControls();}
      }
    },'primary');
    const stop=action('停止',()=>{if(assistantRun){assistantRun.cancelled=true;invoke('cancel').catch(()=>toast('停止失败'));}},'danger');stop.hidden=true;
    const diagnose=action('填入网络诊断',()=>{
      if(!selected||assistantRun)return;
      const p=metrics?.probes?.[selected.id];instruction='网关诊断';picker.value=instruction;
      assistantDraft=input.value=`协议：${session().wire}，出站方式：${selected.proxy?.mode||'direct'}，网关：${metrics?'在线':'离线'}，最近连接池延迟：${p?.warm_ms||'未知'} ms，HTTP 状态：${p?.status||'未知'}。请解释上述数据并给出排查建议。`;draw();
    });
    box.append(row(el('h2','AI 助手'),picker),el('small',context?`${selected.name} · ${channel().model||'尚未选择模型'} · 回复只提供建议，不执行命令`:'请先添加服务商'),input,el('small','发送内容预览'),preview,row(action('选择模型',()=>navigate('models')),diagnose,prepare,run,stop),note,output);draw();show();
    const ext=el('article','','card'),name=el('input'),body=el('textarea');name.placeholder='插件名称';body.placeholder='示例：把以下内容整理成会议纪要：{{input}}';
    const add=action('保存插件',()=>{try{savePlugin(plugin({schema:'turbodesk.prompt.1',name:name.value,prompt:body.value}));}catch{toast('名称和模板不能为空，须包含 {{input}}，不得含凭据。');}});
    const loadFile=action('导入 JSON',()=>importFile('.json',65536,async raw=>{const p=plugin(raw);if(await ask(`添加 ${p.name}？`,p.prompt.slice(0,450)))savePlugin(p);}));
    ext.append(row(el('h2','提示词插件'),el('span','','push'),loadFile),el('small','仅支持声明式模板。不会加载第三方脚本、执行命令或自动联网。模板按明文存储，请勿放入密钥。'),name,body,row(add,action('导出示例',()=>exportPlugin({schema:'turbodesk.prompt.1',...bundled[0]}))));
    for(const p of plugins){ext.append(row(el('strong',p.name),action('使用',()=>{instruction=p.name;render();}),action('导出',()=>exportPlugin(p)),action('删除',async()=>{if(!await ask('删除插件？',p.name))return;const next=plugins.filter(x=>x!==p);if(persist(topic,next)){plugins=next;render();}},'danger')));}
    $('studio').replaceChildren(box,ext);
  }
  async function exportPlugin(p){try{toast(await window.exportText('plugin.json',JSON.stringify(p,null,2)));}catch{toast('无法导出插件');}}
  function init(){
    $('prompt-plugin').onclick=()=>{
      if(!selected||blocked())return;
      assistantDraft=thread().draft;assistantContext=JSON.stringify([selected.id,session().wire,channel().model]);navigate('studio');
    };
    const backup=action('导出配置',async()=>{try{toast(await invoke('backup_config'));}catch{toast('导出失败，请检查下载目录');}});
    const restore=action('导入配置',()=>importFile('.json',256*1024,async data=>{
      if(blocked()||!version||data.schema!=='turbodesk.providers.1'||!Array.isArray(data.providers)||!data.providers.length||data.providers.length+providers.length>32)throw Error();
      if(!await ask('导入为停用的服务商？',`将新增 ${data.providers.length} 个节点，不覆盖现有节点。请在启用前核实所有域名。`))return;
      await invoke('restore_config',{backup:data,version});await settings();toast('已导入，请逐个检查后启用');
    }));
    $('backups').append(row(el('h3','服务商备份'),el('span','','push'),backup,restore),el('small','导出名称、上游地址与保活偏好到下载目录。不含 API Key、代理认证、聊天和路由令牌。恢复时使用新 ID，请重新配置密钥及客户端。'));
    window.TDVoice?.init();window.TDUpdate?.init();
    navigate(page);
  }
  window.exportText=(filename,text)=>invoke('export_text',{filename,text});
  window.restoreThread=async({node,wire,model,messages})=>{
    const p=providers.find(x=>x.id===node&&x.enabled&&x[wire]);
    if(!p||blocked()){toast('原节点不可用或正在操作中');return false;}
    if(!validKey(session(p).key)){selected=p;navigate('access');toast('先解锁原服务商，再从历史中继续');return false;}
    const prior=session(p).channels.get(wire)?.threads.get(model);
    if((prior?.draft||prior?.messages.length)&&!await ask('载入历史对话？','将替换该模型当前的临时对话与草稿。'))return false;
    selected=p;session().wire=wire;channel().model=channel().manual=model;channel().threads.set(model,{messages,draft:'',note:''});navigate('chat');return true;
  };
  window.TDStudio={catalog,render,busy:()=>!!assistantRun,clear(){epoch++;scanning=false;if(assistantRun)invoke('cancel').catch(()=>{});assistantRun=null;assistantReply=assistantDraft=summary=query='';$('studio').replaceChildren();$('unified').replaceChildren();}};
  init();
})();
