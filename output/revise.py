from pathlib import Path
from PIL import Image
from io import BytesIO
import base64,json
root=Path(__file__).parent
s=(root/'TurboDesk-原型.html').read_text()
img=Image.open('/Users/wwy/.dsh/attachments/v1/objects/5e/5e57f0c5b4a879d87a549cda9dbc2ac2ea0c152bf02316ebccdec622538d4d6d').convert('RGB')
icons=[]
for y,count in [(187,7),(419,7),(651,5)]:
 for x in [380,611,843,1075,1305,1537,1768][:count]:
  tile=img.crop((x-50,y-50,x+50,y+50));bg=tile.getpixel((1,1));pixels=[]
  for r,g,b in tile.getdata():
   dist=max(abs(r-bg[0]),abs(g-bg[1]),abs(b-bg[2]));pixels.append((r,g,b,0 if dist<6 else 255))
  tile=tile.convert('RGBA');tile.putdata(pixels);buf=BytesIO();tile.save(buf,'PNG',optimize=True);icons.append('data:image/png;base64,'+base64.b64encode(buf.getvalue()).decode())
# Retain the original reference revision, produce a standalone successor.
def span(a,b,replacement):
 global s
 i=s.index(a);j=s.index(b,i+len(a));s=s[:i]+replacement+'\n'+s[j:]
s=s.replace('TurboDesk · 双声道 / 桌面交互原型','TurboDesk · 双声道 02 / 桌面交互原型').replace("['apps','应用管理','先预览，再把本地入口应用到编程工具。']","['apps','应用管理','从应用桌面选工具，在右侧切换模型、技能、MCP 和记忆，然后模拟启动。']")
s=s.replace('${nav.map(([p,t],i)=>`${[2,6].includes(i)?',"${nav.map(([p,t],i)=>p==='chat'?'':`${[2,6].includes(i)?").replace("title('接着上次聊。',btn('new','＋ 新对话','ink'))","title('接着上次聊。')").replace("${nav.find(x=>x[0]===page)[1]}</i><span class=\"sep\">/</span>${page==='chat'?dialog.length?'本次会话':'新对话':", "${page==='chat'?(dialog.length?'当前会话':'工作台'):nav.find(x=>x[0]===page)[1]}</i><span class=\"sep\">/</span>${page==='chat'?esc(active):").replace("${i===2?'工作台':'偏好'}","${i===2?'工作台':'偏好'}")
s=s.replace('<div class="brand row">${brand}<span class="hide">TurboDesk</span>', '<div class="brand row"><button class="row" data-a="go:chat" title="返回当前会话" style="gap:8px;letter-spacing:inherit">${brand}<span class="hide">TurboDesk</span></button>').replace('class="row pill ink new"','class="row pill ink new"').replace("<div class=\"navblock\">${nav.map", "<div class=\"navblock\">${page!=='chat'&&(draft||dialog.length)?`<button class=\"nav\" title=\"继续当前会话\" data-a=\"go:chat\">${icon('chat')}<span class=\"hide\">继续当前会话</span></button>`:''}${nav.map")
s=s.replace("'0'+(i+1)","'0'+(i+1)").replace('01 — 08　/　桌面设计提案','01 — 08　/　桌面设计提案 02').replace("'从一句话开始，模型与线路在需要时再出现。'","'侧栏只保留新对话；点击品牌标志返回当前会话。'").replace("'把服务商、模型与代理放在一起，省去跨页面找设置。'","'在一个抽屉中填写地址和密钥、刷新模型 ID 并设置默认模型。'")
s=s.replace("${p.custom?'尚未配置':'sk-•••••••• 81A2'}","${p.keyLabel||'sk-•••••••• 81A2'}").replace("${line('模型目录',models.filter", "${line('默认模型',esc(p.defaultModel||models.find(m=>m[1]===node)?.[0]||'未选择'),link('edit','更换'))}${line('模型目录',models.filter")
s=s.replace("${['OpenAI','Claude Code'].map((v,i)=>`<div class=\"kv\">", "${['OpenAI','Claude Code'].map((v,i)=>p.custom&&!(i?p.anth:p.base)?'':`<div class=\"kv\">")
s=s.replace("${line('API Key','仅展示示例，请勿输入真实密钥'", "${line('API Key','仅展示示例，请勿输入真实密钥'")
s=s.replace("case 'key':show('本地密钥'", "case 'key':edit(false);$('apiKey').focus();break;case 'oldKey':show('本地密钥'")
span("case 'oldKey':", "case 'compare':", '')
span('function edit(add)', 'async function copy(text)',r'''const servicePresets=[['自定义','',''],['CRS','https://crs.0w0ai.com/v1','https://crs.0w0ai.com'],['OhMyToken','https://api.ohmytoken.com/v1','https://api.ohmytoken.com'],['DeepSeek','https://api.deepseek.com','https://api.deepseek.com/anthropic'],['OpenAI','https://api.openai.com/v1',''],['Anthropic','','https://api.anthropic.com']];
let catalog=[],selectedID='',lookup=0,returnToApp=false;
function edit(add,back=false){
 returnToApp=back;lookup++;const p=nodes[node];catalog=add?[]:models.filter(m=>m[1]===node).map(m=>m[0]);selectedID=add?'':p.defaultModel||catalog[0]||'';
 show(add?'添加服务商':'编辑服务商',`<div class="provider-form"><small>离线演示 · 仅使用示例密钥，不会访问真实服务。</small>
 ${add?`<label class="field">快速预设<select id="preset">${servicePresets.map(([name],i)=>`<option value="${i}">${name}</option>`).join('')}</select></label>`:''}
 ${field('服务商名称',add?'':p.name,'name','例如：工作账号')}
 ${field('OpenAI 地址',add?'':p.base??'https://'+p.host+'/v1','url','https://api.example.com/v1')}
 ${field('Anthropic 地址（选填）',add?'':p.anth??'https://'+p.host,'claude','https://api.example.com')}
 <div class="row between"><label for="apiKey">API Key</label>${link('demoKey','填入示例密钥')}</div>
 <div class="keyrow row"><input id="apiKey" class="grow mono" placeholder="请输入演示密钥" value="${add?'':'sk-demo-TurboDesk'}" autocomplete="off" spellcheck="false">${ib('eye','minus','隐藏或显示密钥')}</div>
 <div class="row between" style="margin-top:21px"><label for="modelID">模型 ID</label>${btn('fetchIDs',icon('reload')+'刷新模型 ID')}</div>
 <input id="modelID" class="search mono" value="${esc(selectedID)}" maxlength="110" placeholder="刷新后选择，或手动输入 ID" autocomplete="off">
 <small id="catalogNote" role="status"></small><div id="idList"></div><p class="red" id="formError" role="alert"></p>
 <div class="row bottom">${btn('close','取消')}${btn(add?'saveNew':'saveEdit',back?'保存并返回应用':'保存并使用','ink')}</div></div>`,'接入中心　/　服务商与密钥');
 drawIDs();$('preset')?.addEventListener('change',e=>{const [name,url,anth]=servicePresets[+e.target.value];$('name').value=url||anth?name:'';$('url').value=url;$('claude').value=anth;$('apiKey').value='';invalidateIDs()});
 for(const id of ['url','claude','apiKey'])$(id).oninput=invalidateIDs;
 $('modelID').oninput=()=>{selectedID=$('modelID').value.trim();drawIDs()};
}
function invalidateIDs(){lookup++;catalog=[];selectedID='';$('modelID').value='';$('formError').textContent='';drawIDs()}
function drawIDs(){
 $('catalogNote').textContent=catalog.length?`${catalog.length} 个演示模型 · 点击选择默认模型`:'可从示例目录刷新，或直接填写模型 ID';
 $('idList').innerHTML=catalog.map((m,i)=>`<button class="row pickid ${selectedID===m?'blue':''}" data-a="pickid:${i}"><span class="circle ${selectedID===m?'on':''}"></span><span>${esc(m)}</span></button>`).join('');
}
function getService(){
 const name=$('name').value.trim(),base=$('url').value.trim().replace(/\/+$/,''),anth=$('claude').value.trim().replace(/\/+$/,'');
 if(!name||(!anth&&!base))throw Error('请先填写名称和至少一个上游地址。');
 const urls=[base,anth].filter(Boolean).map(v=>{let u;try{u=new URL(v)}catch{throw Error('请输入完整的 HTTPS 地址。')}if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash)throw Error('请使用不含密钥、参数的 HTTPS 地址。');return u});
 if(urls.some(u=>u.hostname!==urls[0].hostname))throw Error('两个地址需使用同一个服务商域名。');
 if(!$('apiKey').value.trim())throw Error('请先填入示例密钥。');return {name,base,anth,host:urls[0].hostname};
}
function fetchIDs(){
 try{const p=getService(),request=++lookup; $('formError').textContent='';$('catalogNote').textContent='正在刷新示例目录…';$('idList').replaceChildren();
 setTimeout(()=>{if(request!==lookup||!$('idList'))return;catalog=p.host.includes('deepseek')?['deepseek-chat','deepseek-reasoner']:p.host==='api.anthropic.com'?['claude-sonnet-4-6','claude-opus-4-6']:p.host==='api.openai.com'?['gpt-5.4','gpt-5.4-mini']:['gpt-6.3-astra','gpt-6.2-astra','gpt-5.4','claude-sonnet-4-6','deepseek-chat'];if(!catalog.includes(selectedID))selectedID=catalog[0];$('modelID').value=selectedID;drawIDs();$('catalogNote').scrollIntoView({block:'nearest'});},420);
 }catch(e){$('formError').textContent=e.message;$('formError').scrollIntoView({block:'nearest'})}
}
function saveService(add){try{const p=getService();const id=$('modelID').value.trim();if(!/^[A-Za-z0-9][A-Za-z0-9_./:@-]{0,109}$/.test(id))throw Error('请选择或填写有效的模型 ID。');
 if(add){node=nodes.length;nodes.push({id:'demo-'+node,delay:86,route:'直连',enabled:true,keep:true})}
 Object.assign(nodes[node],p,{custom:true,keyLabel:'已填写 · 演示',defaultModel:id});
 for(const m of new Set([...catalog,id]))if(!models.some(v=>v[1]===node&&v[0]===m))models.push([m,node,0]);
 active=id;dialog=[];draft='';$('apiKey').value='';if(returnToApp){bindings[appIndex]=models.findIndex(m=>m[0]===id&&m[1]===node);go('apps')}else go('connect');statusText('已使用 '+id+' · 仅本次演示');
 }catch(e){$('formError').textContent=e.message;$('formError').scrollIntoView({block:'nearest'})}}
''')
span("case 'add':edit(true)","case 'compare':",r'''case 'add':edit(true);break;case 'edit':edit(false);break;
 case 'demoKey':$('apiKey').value='sk-demo-TurboDesk';invalidateIDs();break;
 case 'eye':$('apiKey').type=$('apiKey').type==='password'?'text':'password';break;
 case 'fetchIDs':fetchIDs();break;case 'pickid':selectedID=catalog[i];$('modelID').value=selectedID;drawIDs();break;
 case 'saveNew':case 'saveEdit':saveService(k==='saveNew');break;
 case 'key':edit(false);$('apiKey').focus();break;''')
s=s.replace("function dismissSheet(){$('sheet')", "function dismissSheet(){lookup++;if($('apiKey'))$('apiKey').value='';$('sheet')")
s=s.replace("function historyPage(){return title('接着上次聊。')", "function historyPage(){return title('接着上次聊。')")
s=s.replace("const paths={chat:","const paths={reload:'M20 10A8 8 0 1 0 19 16M20 4v6h-6',play:'M7 4v16l13-8Z',folder:'M2 6h8l2 3h10v11H2z',gear:'M4 6h16M4 12h16M4 18h16M9 4v4m7 2v4m-9 2v4',chat:")
s=s.replace("${sent?Math.ceil(dialog.length/2):0}","${sent?dialog.length:0}")
span('function apps()', 'function graph()',Path(root/'desktop.part').read_text().replace('ICON_DATA',json.dumps(icons)))
span("case 'app':show(","case 'motion':", "case 'desk':desktopAction(x,y);break;")
s=s.replace('function paint(){cancelAnimationFrame(raf);',"function paint(){document.body.classList.toggle('desktop-mode',page==='apps');cancelAnimationFrame(raf);")
s=s.replace('</style></head>',(root/'desktop.css').read_text()+'\n</style></head>')
s=s.replace("<button ","<button type=\"button\" ")
s=s.replace('function go(p,n=0){page=p;',"function go(p,n=0){$('toast').hidden=true;page=p;").replace("function show(t,content,label=''){const d=", "function show(t,content,label=''){$('toast').hidden=true;const d=")
s=s.replace("ib('eye','minus'", "ib('eye','eye'").replace('const paths={reload:',"const paths={eye:'M2 12Q12-2 22 12Q12 26 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',reload:")
s=s.replace('点击应用将它置顶，完成后退出排序。','点击应用将它置顶，完成后退出排序。').replace("'应用管理','从应用桌面", "'应用管理','从应用桌面")
s=s.replace("${i===2?'工作台':'偏好'}", "${i===2?'工作台':'偏好'}").replace('class="brand row"','class="brand row"').replace('</style></head>', '.brand>.row{flex:1;min-width:0}.brand .end{flex:none}.brand .icon{width:24px}.slim .brand .end{margin:auto}.brand>.row>svg{flex:none}@media(max-width:1080px){.brand>.row{font-size:17px}.brand button>svg{width:26px;height:26px}}\n</style></head>')
(root/'TurboDesk-原型-v2.html').write_text(s)
