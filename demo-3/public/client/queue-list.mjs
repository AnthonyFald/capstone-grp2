const svgNS = 'http://www.w3.org/2000/svg';

function iconButton(kind, label) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'queue-icon queue-' + kind;
  button.title = label;
  button.setAttribute('aria-label',label);
  const svg = document.createElementNS(svgNS,'svg');
  svg.setAttribute('viewBox','0 0 24 24');
  svg.setAttribute('aria-hidden','true');
  const path = document.createElementNS(svgNS,'path');
  path.setAttribute('d',kind === 'trash'
    ? 'M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1-13 M10 10v7 M14 10v7'
    : 'M9 5h.01 M15 5h.01 M9 12h.01 M15 12h.01 M9 19h.01 M15 19h.01');
  path.setAttribute('fill','none');
  path.setAttribute('stroke','currentColor');
  path.setAttribute('stroke-linecap','round');
  path.setAttribute('stroke-linejoin','round');
  path.setAttribute('stroke-width',kind === 'trash' ? '1.7' : '3.8');
  svg.append(path);
  button.append(svg);
  return button;
}

export const prioritize = (items,kind) => [...items.filter(r => r.kind===kind), ...items.filter(r => r.kind!==kind)];

export function createQueueList({$,runRow,manageQueue}) {
  const list = $('queued-runs');
  const dialog = $('queue-remove-dialog');
  const select = $('priority-kind');
  const priority = $('prioritize-kind');
  const announce = text => { $('queue-announcement').textContent = text; };
  let waiting = [], slots = [], drag = null, removal = null, busy = false, signature = null;
  let latest = null, pendingOrder = null;
  const rows = new Map();
  const shifts = new WeakMap();
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let landing = null;

  function syncPriority() {
    const sorted = prioritize(waiting,select.value);
    priority.disabled = busy || !!drag || sorted.every((item,i) => item===waiting[i]);
    select.disabled = busy || !!drag;
    for (const opt of select.options) if (opt.value) opt.disabled = !waiting.some(run => run.kind===opt.value);
  }

  function persist(order,focusId) {
    if (order.every((item,i) => item===waiting[i])) return false;
    pendingOrder = order;
    manageQueue({action:'reorder',items:order.map(({id,slot}) => ({id,slot}))}).then(() => {
      if (focusId && document.activeElement===document.body) rows.get(focusId)?.querySelector('.queue-grip')?.focus();
    });
    return true;
  }
  select.addEventListener('change',syncPriority);
  priority.addEventListener('click',() => persist(prioritize(waiting,select.value)));

  function openRemove(run) {
    removal = run;
    $('queue-remove-description').textContent = '“' + run.title + '” will stop processing. You can still find it under Unfinished submissions.';
    dialog.showModal();
  }
  $('confirm-remove').addEventListener('click',() => {
    const run = removal;
    dialog.close();
    if (run) manageQueue({action:'remove',id:run.id});
  });
  dialog.addEventListener('close',() => { removal = null; });

  function preview(index) {
    const from = drag.order.indexOf(drag.run);
    if (from===index || index<0 || index>=waiting.length) return;
    drag.order.splice(from,1);
    drag.order.splice(index,0,drag.run);
    // Only movable rows trade places. All other rows retain their positions.
    const layout = [...list.children];
    const moving = layout.filter(row => row!==rows.get(drag.run.id) || drag.pointer==null);
    const before = moving.map(row => row.getBoundingClientRect().top);
    moving.forEach(row => shifts.get(row)?.cancel());
    slots.forEach((slot,i) => { layout[slot] = rows.get(drag.order[i].id); });
    layout.forEach((row,i) => {
      if (list.children[i]!==row) list.insertBefore(row,list.children[i]);
    });
    if (!reducedMotion.matches) {
      const offsets = moving.map((row,i) => before[i]-row.getBoundingClientRect().top);
      moving.forEach((row,i) => {
        if (Math.abs(offsets[i])<1) return;
        shifts.set(row,row.animate([{transform:'translateY('+offsets[i]+'px)'},{transform:'none'}],
          {duration:180,easing:'cubic-bezier(.2,.8,.25,1)'}));
      });
    }
    if (drag.pointer==null) drag.handle.focus();
    announce(drag.run.title + ', position ' + (index+1) + ' of ' + waiting.length);
  }

  function placeCard(x,y) {
    return 'translate3d('+x+'px,'+y+'px,0)';
  }

  function moveCard() {
    const {card,x,y,offsetX,offsetY,order,run} = drag;
    card.style.transform = placeCard(x-offsetX,y-offsetY);
    // Hit-test the settled slots, so a row sliding under the pointer can't
    // trigger a second reorder before its animation has finished.
    const localY = y-list.getBoundingClientRect().top;
    const others = order.filter(item => item!==run);
    const before = others.findIndex(item => {
      const row = rows.get(item.id);
      return localY < row.offsetTop + row.offsetHeight/2;
    });
    preview(before<0 ? others.length : before);
  }

  function scrollWhileDragging() {
    if (!drag?.card) return;
    const edge = 56, bounds = list.getBoundingClientRect();
    const up = drag.y<edge && bounds.top<0;
    const down = drag.y>window.innerHeight-edge && bounds.bottom>window.innerHeight;
    if (up || down) {
      const distance = up ? drag.y-edge : drag.y-window.innerHeight+edge;
      window.scrollBy(0,Math.max(-12,Math.min(12,distance/4)));
      moveCard();
    }
    drag.frame = requestAnimationFrame(scrollWhileDragging);
  }

  function clearLanding() {
    if (!landing) return;
    const {id,card,animation} = landing;
    landing = null;
    animation.cancel();
    card.remove();
    rows.get(id)?.classList.remove('queue-gap');
    list.inert = false;
    if (latest) render(...latest);
  }

  function begin(run,handle,event) {
    if (drag || landing || busy || waiting.length<2) return;
    const pointer = event?.pointerId ?? null;
    drag = {run,handle,pointer,order:[...waiting]};
    const row = rows.get(run.id);
    handle.setAttribute('aria-pressed','true');
    if (event) {
      list.setPointerCapture(pointer);
      const rect = row.getBoundingClientRect();
      const card = row.cloneNode(true);
      card.setAttribute('aria-hidden','true');
      card.inert = true;
      card.classList.add('queue-floating');
      card.style.width = rect.width+'px';
      card.style.height = rect.height+'px';
      card.style.transform = placeCard(rect.left,rect.top);
      document.body.append(card);
      row.classList.add('queue-gap');
      Object.assign(drag,{card,x:event.clientX,y:event.clientY,offsetX:event.clientX-rect.left,offsetY:event.clientY-rect.top});
      drag.frame = requestAnimationFrame(scrollWhileDragging);
    } else row.classList.add('queue-dragging');
    syncPriority();
  }

  function finish(commit) {
    if (!drag) return;
    const {order,run,handle,pointer,card,frame} = drag;
    drag = null;
    const row = rows.get(run.id);
    row.classList.remove('queue-dragging','queue-gap');
    if (card) {
      cancelAnimationFrame(frame);
      if (commit && !reducedMotion.matches) {
        const rect = row.getBoundingClientRect();
        const animation = card.animate([{transform:card.style.transform},{transform:placeCard(rect.left,rect.top)}],
          {duration:145,easing:'ease-out',fill:'forwards'});
        landing = {id:run.id,card,animation};
        row.classList.add('queue-gap');
        list.inert = true;
        animation.onfinish = () => { if (landing?.card===card) clearLanding(); };
      } else card.remove();
    }
    handle.setAttribute('aria-pressed','false');
    if (pointer!=null && list.hasPointerCapture(pointer)) list.releasePointerCapture(pointer);
    signature = null;
    if (!commit || !persist(order,pointer==null ? run.id : null)) render(...latest);
    if (pointer==null) rows.get(run.id)?.querySelector('.queue-grip')?.focus();
    announce(commit ? 'Reordering finished.' : 'Reordering canceled.');
  }

  list.addEventListener('pointermove',event => {
    if (!drag || drag.pointer!==event.pointerId) return;
    drag.x = event.clientX;
    drag.y = event.clientY;
    moveCard();
  });
  window.addEventListener('scroll',() => { if (drag?.card) moveCard(); },{passive:true});
  list.addEventListener('pointerup',e => { if (drag?.pointer===e.pointerId) finish(true); });
  list.addEventListener('lostpointercapture',e => { if (drag?.pointer===e.pointerId) finish(false); });
  list.addEventListener('pointercancel',e => { if (drag?.pointer===e.pointerId) finish(false); });
  window.addEventListener('blur',() => finish(false));
  window.addEventListener('keydown',event => {
    if (drag && event.key==='Escape') { event.preventDefault(); finish(false); }
  });

  function grip(run) {
    const handle = iconButton('grip','Reorder ' + run.title);
    handle.setAttribute('aria-pressed','false');
    handle.setAttribute('aria-describedby','queue-drag-help');
    handle.disabled = busy || waiting.length<2;
    handle.addEventListener('pointerdown',event => {
      if (event.button!==0 || !event.isPrimary) return;
      event.preventDefault();
      begin(run,handle,event);
    });
    handle.addEventListener('keydown',event => {
      if (event.key===' ' || event.key==='Enter') {
        event.preventDefault();
        if (event.repeat) return;
        if (!drag) begin(run,handle,null);
        else if (drag.handle===handle) finish(true);
      } else if (drag?.handle===handle && drag.pointer==null) {
        const index = drag.order.indexOf(run);
        const positions = {ArrowUp:index-1,ArrowDown:index+1,Home:0,End:waiting.length-1};
        if (event.key in positions) { event.preventDefault(); preview(positions[event.key]); }
        else if (event.key==='Tab') finish(false);
      }
    });
    return handle;
  }

  function render(ordered,manager,pending) {
    latest = [ordered,manager,pending];
    const key = JSON.stringify(latest);
    if (drag || landing || signature===key) return;
    signature = key;
    busy = pending;
    if (!pending) pendingOrder = null;
    const canManage = run => run.owner || manager;
    if (pendingOrder) {
      const replacements = pendingOrder.filter(item => ordered.some(run => run.id===item.id && run.status==='queued'));
      const ids = new Set(replacements.map(run => run.id));
      let index = 0;
      ordered = ordered.map(run => ids.has(run.id) ? replacements[index++] : run);
    }
    waiting = ordered.filter(run => run.status==='queued' && canManage(run));
    slots = [];
    rows.clear();
    list.replaceChildren(...ordered.map((run,i) => {
      const row = runRow(run);
      rows.set(run.id,row);
      row.classList.add('queue-row');
      if (!canManage(run)) return row;
      if (run.status==='queued') {
        slots.push(i);
        row.prepend(grip(run));
      }
      const remove = iconButton('trash','Remove ' + run.title + ' from queue');
      remove.disabled = busy;
      remove.addEventListener('click',() => openRemove(run));
      row.querySelector('.actions').append(remove);
      return row;
    }));
    $('queue-priority').hidden = new Set(waiting.map(run => run.kind)).size<2;
    syncPriority();
  }
  function reset() {
    if (drag) finish(false);
    clearLanding();
    signature = null;
    latest = null;
    pendingOrder = null;
    rows.clear();
    waiting = [];
    select.value = '';
    if (dialog.open) dialog.close();
  }
  return {render,reset};
}
