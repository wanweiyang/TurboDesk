// A local canvas, never a remote web view. Only draw when the welcome panel is visible.
(() => {
  'use strict';
  const canvas=$('silk');
  if (!canvas.getContext) return;
  const ctx=canvas.getContext('2d');
  const reduce=matchMedia('(prefers-reduced-motion: reduce)'),system=matchMedia('(prefers-color-scheme: dark)');
  let frame=0,prev=0;
  function paint(t) {
    if (document.hidden||$('chat').hidden||$('welcome').hidden) return;
    const move=$('motion').checked&&!reduce.matches;
    if(move)frame=requestAnimationFrame(paint);
    if(move&&t-prev<48)return;
    prev=t;
    const w=canvas.clientWidth,h=canvas.clientHeight,d=Math.min(2,devicePixelRatio||1);
    if(!w||!h)return;
    if(canvas.width!==Math.round(w*d)||canvas.height!==Math.round(h*d)){
      canvas.width=Math.round(w*d);canvas.height=Math.round(h*d);
    }
    ctx.setTransform(d,0,0,d,0,0);ctx.clearRect(0,0,w,h);
    const night=document.documentElement.dataset.theme==='dark',phase=Math.sin(t*.00055)*.45;
    for(const r of [1,0]){
      const g=ctx.createLinearGradient(0,0,w,0);
      const col=r?(night?'255,138,88':'255,104,61'):(night?'104,185,255':'27,94,255');
      for(const [p,a] of [[0,.04],[.12,.27],[.32,.62],[.5,.2],[.67,.62],[.88,.3],[1,.04]])g.addColorStop(p,`rgba(${col},${a})`);
      ctx.strokeStyle=g;ctx.lineWidth=.75;
      for(let i=0;i<42;i++){
        const q=i/41-.5;ctx.beginPath();
        for(let x=0;x<w+4;x+=4){
          const u=x/w,env=.33+.67*Math.sin(Math.PI*Math.abs(u-.5)*1.83),a=u*10+phase+r*2.6;
          const twist=q*(.26*Math.cos(a*1.32)+.115*Math.sin(u*19+q*2+phase));
          const y=h*(.54+env*(.142*Math.sin(a-q*.72)+.068*Math.cos(u*19+q+phase+r*2.7)+twist));
          if(x===0)ctx.moveTo(x,y);else ctx.lineTo(x,y);
        }
        ctx.globalAlpha=.5+.32*Math.sin(i*.072);ctx.stroke();
      }
    }
  }
  function refresh(){
    cancelAnimationFrame(frame);prev=-100;
    const theme=$('theme').value;
    document.documentElement.dataset.theme=theme==='system'?(system.matches?'dark':'light'):theme;
    document.documentElement.dataset.motion=$('motion').checked&&!reduce.matches?'on':'off';
    paint(0);
  }
  try{
    const theme=localStorage.getItem('td:theme');
    if(['system','light','dark'].includes(theme))$('theme').value=theme;
    $('motion').checked=localStorage.getItem('td:motion')!=='off';
  }catch{}
  $('motion').onchange=$('theme').onchange=()=>{
    try{localStorage.setItem('td:theme',$('theme').value);localStorage.setItem('td:motion',$('motion').checked?'on':'off');}catch{}
    refresh();
  };
  system.addEventListener('change',refresh);reduce.addEventListener('change',refresh);
  new ResizeObserver(refresh).observe(canvas);
  document.addEventListener('visibilitychange',refresh);
  window.refreshSilk=refresh;refresh();
})();
