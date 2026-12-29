from pathlib import Path
root=Path(__file__).parent
s=(root/'TurboDesk-原型-v2.html').read_text()
def change(old,new):
 global s
 assert s.count(old)==1,old
 s=s.replace(old,new)
change('双声道 02','双声道 03')
change('桌面设计提案 02','桌面设计提案 03')
change('从应用桌面选工具，在右侧切换模型、技能、MCP 和记忆，然后模拟启动。','选应用和模型，按应用独立开关图片输入、1M 上下文、联网搜索，在启动前核对。')
change('</style></head>', '''
.appInfo .caps{margin:8px 0 13px;flex:none}
.cap-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;font-size:12px;color:var(--sub)}
.cap-help{border:1px solid var(--line);border-radius:50%;width:19px;height:19px;text-align:center;line-height:17px;font-size:12px}
.cap-options{display:flex;gap:6px;flex-wrap:wrap}
.cap-options label{flex:auto;display:flex;align-items:center;justify-content:center;gap:7px;white-space:nowrap;padding:7px 8px;border-radius:9px;cursor:pointer;background:var(--bg);border:1px dashed var(--line);font-size:12px;color:var(--sub);line-height:1.3}
.cap-options label:has(input:checked){background:var(--tint);color:var(--blue);border:1px solid color-mix(in srgb,var(--blue) 25%,transparent)}
.cap-options label:hover{border-color:var(--blue)}.cap-options input{cursor:pointer;margin:0;width:14px;height:14px;accent-color:var(--blue)}
#cap-summary{font-size:12px;color:var(--blue);white-space:nowrap}.appInfo{min-width:0}.appInfo>.items{min-height:0}
@media(min-width:741px) and (max-width:1250px){.cap-options{gap:4px}.cap-options label{padding:7px 5px;gap:4px;font-size:11.5px}.cap-options input{width:13px;height:13px}}
@media(min-width:741px) and (max-width:1450px){.desk{grid-template-columns:minmax(0,1fr) 308px}.appInfo{padding-inline:15px}.cap-options{gap:4px}.cap-options label{font-size:12px;padding:7px 5px;gap:4px}.cap-options input{width:13px;height:13px}}
@media(max-width:1100px){#cap-summary{display:none}}
@media(max-height:720px) and (min-width:741px){.appInfo .caps{margin:4px 0 8px}.cap-head{margin-bottom:4px}.model-pick{padding:6px 8px}.infoFoot{margin-top:7px;padding-top:8px}}
</style></head>''')
change('function appDetail(){', '''const capabilityNames=['Image','1M 上下文','Web Search'];
const capabilityHints=['允许把图片作为模型输入，不代表支持图片生成。','请求最多约 100 万 Token 的上下文窗口。较长输入可能增加等待时间和费用。','允许应用调用联网搜索。搜索词可能发送至外部搜索服务。'];
const appCapabilities=products.map((_,index)=>[index===3,index===3,false]);
function enabledCaps(){return capabilityNames.filter((_,i)=>appCapabilities[appIndex][i]).join(' · ')||'未开启扩展能力'}
function capPanel(){return `<div class="caps"><div class="cap-head"><span>模型能力 · 当前应用</span><button type="button" class="cap-help" data-a="desk:capHelp" aria-label="模型能力说明" title="查看能力说明">?</button></div><div class="cap-options" role="group" aria-label="模型能力">${capabilityNames.map((name,i)=>`<label title="${capabilityHints[i]}">${name}<input type="checkbox" data-cap="${i}" aria-label="${name}" ${appCapabilities[appIndex][i]?'checked':''}></label>`).join('')}</div></div>`}
document.addEventListener('change',e=>{
 if(!e.target.matches('input[data-cap]'))return;
 appCapabilities[appIndex][Number(e.target.dataset.cap)]=e.target.checked;
 $('cap-summary').textContent=enabledCaps();
});
function appDetail(){''')
change('<div class="items">${details}', '${appTab===0?capPanel():\'\'}<div class="items">${details}')
change('<label class="row"><input type="checkbox" id="quickStart"','<span id="cap-summary" aria-live="polite">${enabledCaps()}</span><label class="row"><input type="checkbox" id="quickStart"')
change("case 'sub':appTab=i;break;", """case 'sub':appTab=i;break;
 case 'capHelp':show('模型能力',`<p class="sub">只影响 ${name} 的启动偏好，切换应用互不影响。</p>${capabilityNames.map((t,j)=>line(t,capabilityHints[j],`<small class="${appCapabilities[appIndex][j]?'blue':''}">${appCapabilities[appIndex][j]?'已开启':'已关闭'}</small>`)).join('')}<p class="sub">这是离线原型，开关不改变模型本身的能力。实际可用性取决于应用、模型和上游服务商。</p>${btn('close','知道了','ink')}`,'应用管理　/　模型');return;""")
change("${line('模型 ID',esc(m[0]))}${line('本地入口'", "${line('模型 ID',esc(m[0]))}${line('已选能力',enabledCaps())}${line('本地入口'")
change('仅演示启动过程，不会写入配置或打开本机软件。','能力开关仅代表应用偏好，实际支持情况以模型和服务商为准。演示不会联网或修改真实配置。')
change("case 'confirm':running.add(appIndex);dismissSheet();statusText(name+' 已模拟启动');break;", "case 'confirm':running.add(appIndex);dismissSheet();statusText(name+' 已模拟启动 · '+enabledCaps());break;")
change("window.addEventListener('resize',background);paint();", "window.addEventListener('resize',background);page='apps';paint();")
(root/'TurboDesk-原型-v3.html').write_text(s)
