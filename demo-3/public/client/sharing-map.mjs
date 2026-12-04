const svgNS='http://www.w3.org/2000/svg';
function shape(tag,attributes={},text) {
  const node=document.createElementNS(svgNS,tag);
  for (const [key,value] of Object.entries(attributes)) node.setAttribute(key,String(value));
  if (text!==undefined) node.textContent=text;
  return node;
}

export function sharingMap({members,paths,element,button,itemButton}) {
  const root=element('div',null,'sharing-map');
  const toolbar=element('div',null,'map-toolbar');
  const chart=shape('svg',{class:'network-chart',role:'group','aria-label':'Project information sharing map'});
  const panel=element('section',null,'map-inspector');
  const zoomText=element('output');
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
  const width=Math.max(480,Math.max(...xs)-Math.min(...xs)+248);
  const height=Math.max(245,Math.max(...ys)-Math.min(...ys)+112);
  const home={x:(Math.max(...xs)+Math.min(...xs))/2,y:(Math.max(...ys)+Math.min(...ys))/2};
  let center={...home}, zoom=1,drag=null;
  function view() {
    chart.setAttribute('viewBox',[center.x-width/(2*zoom),center.y-height/(2*zoom),width/zoom,height/zoom].join(' '));
    zoomText.textContent=Math.round(zoom*100)+'%';
  }
  function scale(factor) {zoom=Math.max(.4,Math.min(5,zoom*factor));view();}
  const reset=()=>{center={...home};zoom=1;view();};
  toolbar.append(button('Zoom out',()=>scale(1/1.25)),zoomText,button('Zoom in',()=>scale(1.25)),button('Fit map',reset));
  const selectable=new Map();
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
    const ends={x1:a.x,y1:a.y,x2:b.x,y2:b.y};
    g.append(shape('line',{...ends,class:'map-hit'}),shape('line',{...ends,class:'map-edge'}),
      shape('circle',{cx:mid.x,cy:mid.y,r:15,class:'map-count'}),shape('text',{x:mid.x,y:mid.y+4,class:'map-number'},link.count));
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
    const name=p.name.length>22?p.name.slice(0,21)+'…':p.name;
    g.append(shape('rect',{x:-98,y:-27,width:196,height:54,rx:11,class:'map-card '+(p.role==='gc_manager'?'map-manager':'')}),
      shape('text',{x:0,y:-3,class:'map-name'},name),shape('text',{x:0,y:16,class:'map-role'},p.roleLabel));
    chart.append(g);
  }
  function local(x,y){return new DOMPoint(x,y).matrixTransform(chart.getScreenCTM().inverse());}
  chart.addEventListener('pointerdown',e=>{
    if (e.target.closest('.map-target')||e.button!==0) return;
    drag={id:e.pointerId,at:local(e.clientX,e.clientY)};chart.setPointerCapture(e.pointerId);
  });
  chart.addEventListener('pointermove',e=>{
    if(drag?.id!==e.pointerId)return;
    const at=local(e.clientX,e.clientY);center.x+=drag.at.x-at.x;center.y+=drag.at.y-at.y;view();
  });
  chart.addEventListener('lostpointercapture',()=>{drag=null;});
  chart.addEventListener('wheel',e=>{if(e.ctrlKey||e.metaKey){e.preventDefault();scale(e.deltaY<0?1.15:1/1.15);}}, {passive:false});
  panel.append(element('h3','Explore sharing paths'),element('p','Select a line to open its shared items, or a person to see their connections. Drag the background to pan.'));
  root.append(toolbar,chart,panel);view();return root;
}
