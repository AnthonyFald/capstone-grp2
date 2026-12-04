const svgNS='http://www.w3.org/2000/svg';
function shape(tag,attributes={},text) {
  const node=document.createElementNS(svgNS,tag);
  for (const [key,value] of Object.entries(attributes)) node.setAttribute(key,String(value));
  if (text!==undefined) node.textContent=text;
  return node;
}

export function sharingMap({members,paths,element,itemButton}) {
  const root=element('div',null,'sharing-map');
  const defs=shape('defs');
  const chart=shape('svg',{class:'network-chart',role:'group',tabindex:0,'aria-label':'Project information sharing map'});
  const panel=element('section',null,'map-inspector');
  chart.append(defs);
  const people=new Map(members.map(p=>[p.id,p]));
  const links=new Map();
  for (const path of paths) {
    const key=[path.from.id,path.to.id].sort().join('/');
    if (!links.has(key)) links.set(key,{key,a:path.from,b:path.to,paths:[],count:0});
    const link=links.get(key);
    link.paths.push(path); link.count+=path.items.length;
  }
  const ordered=[...members].sort((a,b)=>Number(b.role==='gc_manager')-Number(a.role==='gc_manager') || a.name.localeCompare(b.name));
  const radius=Math.max(125,ordered.length*41);
  const points=new Map(ordered.map((p,i)=>{
    const angle=-Math.PI/2 + (ordered.length===2?Math.PI/2:0) + 2*Math.PI*i/ordered.length;
    return [p.id,{x:ordered.length===1?0:radius*1.35*Math.cos(angle),y:ordered.length===1?0:radius*Math.sin(angle)}];
  }));
  const coords=[...points.values()];
  if (!coords.length) {root.append(element('p','No project members to show.'));return root;}
  const xs=coords.map(p=>p.x), ys=coords.map(p=>p.y);
  const width=Math.max(430,Math.max(...xs)-Math.min(...xs)+300);
  const height=Math.max(245,Math.max(...ys)-Math.min(...ys)+112);
  const home={x:(Math.max(...xs)+Math.min(...xs))/2,y:(Math.max(...ys)+Math.min(...ys))/2};
  let center={...home}, zoom=1,drag=null;
  function view() {
    chart.setAttribute('viewBox',[center.x-width/(2*zoom),center.y-height/(2*zoom),width/zoom,height/zoom].join(' '));

  }
  function local(x,y) {return new DOMPoint(x,y).matrixTransform(chart.getScreenCTM().inverse());}
  function move(anchor,clientX,clientY,factor=1) {
    zoom=Math.max(.35,Math.min(6,zoom*factor));view();
    const after=local(clientX,clientY);
    center.x+=anchor.x-after.x;center.y+=anchor.y-after.y;view();
  }
  const tone=p=>p.role.startsWith('gc_')?'gc':p.role.startsWith('architect_')?'design':p.role.startsWith('sub_')?'sub':p.role==='concrete'?'concrete':'trade';
  const selectable=new Map();
  function clearSelection() {
    for (const node of selectable.values()) node.setAttribute('aria-pressed','false');
    panel.replaceChildren(element('h3','Explore sharing paths'),element('p','Select a person or connection to see shared items. Scroll or pinch to zoom. Drag to pan.'));
  }
  function target(key,label,draw) {
    const g=shape('g',{class:'map-target',role:'button',tabindex:0,'aria-label':label,'aria-pressed':'false'});
    g.append(shape('title',{},label));
    selectable.set(key,g);
    function select() {
      for(const [id,node] of selectable) node.setAttribute('aria-pressed',String(id===key));
      panel.replaceChildren();draw();
    }
    g.addEventListener('click',select);
    g.addEventListener('keydown',e=>{if (e.key==='Enter'||e.key===' ') {e.preventDefault();select();}});
    return g;
  }
  function listPath(path) {
    const block=element('div'),list=element('ul');
    block.append(element('h4',path.from.name+' → '+path.to.name));
    for(const item of path.items){const li=element('li');li.append(itemButton(item));list.append(li);}
    block.append(list);panel.append(block);
  }
  function showLink(link) {
    panel.append(element('h3','Shared files and records'));
    link.paths.forEach(listPath);
  }
  for (const link of links.values()) {
    const a=points.get(link.a.id),b=points.get(link.b.id);
    const mid={x:(a.x+b.x)/2,y:(a.y+b.y)/2};
    const g=target(link.key,link.a.name+' and '+link.b.name+', '+link.count+' shared items',()=>showLink(link));
    const gradientId='edge-'+defs.childElementCount;
    const gradient=shape('linearGradient',{id:gradientId,gradientUnits:'userSpaceOnUse',x1:a.x,y1:a.y,x2:b.x,y2:b.y});
    gradient.append(shape('stop',{offset:'0%','data-tone':tone(people.get(link.a.id))}),shape('stop',{offset:'100%','data-tone':tone(people.get(link.b.id))}));
    defs.append(gradient);
    const dx=b.x-a.x,dy=b.y-a.y,dist=Math.hypot(dx,dy)||1,bend=Math.min(32,dist*.09);
    const control={x:mid.x-dy/dist*bend,y:mid.y+dx/dist*bend};
    const path='M '+a.x+' '+a.y+' Q '+control.x+' '+control.y+' '+b.x+' '+b.y;
    const label={x:(mid.x+control.x)/2,y:(mid.y+control.y)/2};
    g.append(shape('path',{d:path,class:'map-hit'}),shape('path',{d:path,class:'map-edge',stroke:'url(#'+gradientId+')'}),
      shape('rect',{x:label.x-17,y:label.y-11,width:34,height:22,rx:11,class:'map-count'}),shape('text',{x:label.x,y:label.y+4,class:'map-number'},link.count));
    chart.append(g);
  }
  for (const [id,p] of people) {
    const point=points.get(id);
    const g=target(id,p.name+', '+p.roleLabel,()=>{
      panel.append(element('h3',p.name),element('p',p.roleLabel,'field-help'));
      const related=[...links.values()].filter(link=>link.a.id===id||link.b.id===id);
      if (!related.length) panel.append(element('p','No shared items yet.'));
      related.forEach(link=>link.paths.forEach(listPath));
    });
    g.setAttribute('transform','translate('+point.x+' '+point.y+')');
    g.setAttribute('data-tone',tone(p));
    const initials=p.name.trim().split(/\s+/).filter((_,i,parts)=>i===0 || i===parts.length-1).map(part=>part[0]).join('').toUpperCase();
    const shorten=(text,limit)=>text.length>limit?text.slice(0,limit-1)+'…':text;
    g.append(shape('rect',{x:-111,y:-29,width:222,height:58,rx:16,class:'map-card'}),
      shape('rect',{x:-100,y:-18,width:36,height:36,rx:12,class:'map-avatar'}),
      shape('text',{x:-82,y:5,class:'map-initials'},initials),
      shape('text',{x:-53,y:-3,class:'map-name'},shorten(p.name,20)),
      shape('text',{x:-53,y:15,class:'map-role'},shorten(p.roleLabel,26)));
    chart.append(g);
  }
  const pointers=new Map();
  const gesture=()=>{
    const [a,b]=[...pointers.values()];
    return b ? {x:(a.x+b.x)/2,y:(a.y+b.y)/2,distance:Math.hypot(b.x-a.x,b.y-a.y)} : {...a,distance:0};
  };
  let suppressClick=false;
  chart.addEventListener('pointerdown',e=>{
    if (e.button!==0) return;
    if (!pointers.size) suppressClick=false;
    pointers.set(e.pointerId,{x:e.clientX,y:e.clientY});
    drag=gesture();
    // Capture on the hit element so a stationary tap still selects its card.
    e.target.setPointerCapture(e.pointerId);
    if (pointers.size>1) suppressClick=true;
  });
  chart.addEventListener('pointermove',e=>{
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId,{x:e.clientX,y:e.clientY});
    const next=gesture();
    if (!suppressClick && Math.hypot(next.x-drag.x,next.y-drag.y)<4) return;
    suppressClick=true;
    move(local(drag.x,drag.y),next.x,next.y,drag.distance && next.distance ? next.distance/drag.distance : 1);
    drag=next;
  });
  function release(e) {
    pointers.delete(e.pointerId);
    drag=pointers.size?gesture():null;
  }
  for (const event of ['pointerup','pointercancel','lostpointercapture']) chart.addEventListener(event,release);
  chart.addEventListener('click',e=>{
    if (suppressClick && e.detail) {
      suppressClick=false;
      e.stopPropagation();
      return;
    }
    if (e.target===chart) clearSelection();
  },true);
  chart.addEventListener('wheel',e=>{
    e.preventDefault();
    const pixels=e.deltaY*(e.deltaMode===1?16:e.deltaMode===2?chart.clientHeight:1);
    move(local(e.clientX,e.clientY),e.clientX,e.clientY,Math.exp(-Math.max(-500,Math.min(500,pixels))*(e.ctrlKey ? .008 : .002)));
  },{passive:false});
  chart.addEventListener('keydown',e=>{
    const steps={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]};
    if (e.key==='Escape') {
      clearSelection();
      chart.focus({preventScroll:true});
    } else if (Object.hasOwn(steps,e.key)) {
      e.preventDefault();center.x+=steps[e.key][0]*40/zoom;center.y+=steps[e.key][1]*40/zoom;view();
    } else if (['+','=','-','Home'].includes(e.key)) {
      e.preventDefault();
      if (e.key==='Home') {center={...home};zoom=1;}
      else zoom=Math.max(.35,Math.min(6,zoom*(e.key==='-' ? .8 : 1.25)));
      view();
    }
  });
  clearSelection();
  root.append(chart,panel);view();return root;
}
