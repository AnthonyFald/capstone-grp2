import {accessRoles} from './project-roles.mjs';

const kinds = {drawing:'Floor plan',document:'Document',task:'Task',milestone:'Milestone',rfi:'RFI coordination',daily:'Daily report',meeting:'Meeting notes'};

export function createTeamPage({$,api,element,button,openItem,refresh}) {
  let snapshot, account, manager, data, section, request=0, focus='', query='';
  const root = $('team-content'), tabs = $('team-tabs'), status = $('team-status');
  const dialog = $('team-dialog'), form = $('team-form'), fields = $('team-fields');
  let mutation;
  const person = id => data.members.find(p=>p.id===id);
  const option = (value,label) => new Option(label,value);
  function clear() {
    request++;
    snapshot = account = data = null;
    section = ''; query = focus = '';
    root.replaceChildren(); tabs.replaceChildren(); fields.replaceChildren();
    if (dialog.open) dialog.close();
  }
  async function load(dashboard) {
    if (snapshot===dashboard) return;
    if (account!==dashboard.user.id) clear();
    snapshot=dashboard; account=dashboard.user.id; manager=!!dashboard.capabilities.invite;
    if (!section) section=manager?'members':'paths';
    const ticket=++request;
    if (!data) status.textContent='Loading access…';
    try {
      const result=await api('/access');
      if (request!==ticket) return;
      if (data && JSON.stringify(data)===JSON.stringify(result)) return;
      data=result; status.textContent=''; render();
    } catch(error) {
      if (request!==ticket) return;
      snapshot=null; data=null; root.replaceChildren(); tabs.replaceChildren(); status.textContent=error.message;
    }
  }
  function openDialog(title,description,save) {
    $('team-dialog-title').textContent=title;
    $('team-dialog-help').textContent=description;
    $('team-error').textContent=''; fields.replaceChildren(); mutation=save;
    dialog.showModal();
  }
  function checkbox(group,key,value,label,checked) {
    const row=element('label',null,'check'), input=document.createElement('input');
    input.type='checkbox'; input.name=key; input.value=value; input.checked=checked;
    row.append(input,document.createTextNode(label)); group.append(row);
  }
  function editItem(item) {
    openDialog(item.title,'The uploader and GC managers always have access. Role assignments include current and future members in that role. For a review, access includes the submitted text and result.',
      values=>api('/access',{itemId:item.id,version:item.version,people:values.getAll('people'),roles:values.getAll('roles')}));
    const individuals=element('fieldset'), roles=element('fieldset');
    individuals.append(element('legend','Specific people')); roles.append(element('legend','Project roles'));
    const eligible=data.members.filter(p=>p.id!==item.owner && p.role!=='gc_manager');
    for (const p of eligible) checkbox(individuals,'people',p.id,p.name+' · '+p.roleLabel,item.people.includes(p.id));
    if (!eligible.length) individuals.append(element('p','No additional members yet. Invite a teammate to assign them directly.','field-help'));
    for (const [key,label] of Object.entries(accessRoles)) if (key!=='gc_manager') checkbox(roles,'roles',key,label,item.roles.includes(key));
    fields.append(individuals,roles);
  }
  function editRole(p) {
    const select=document.createElement('select');
    select.name='role';
    for (const [key,label] of Object.entries(accessRoles)) if (key!=='gc_manager') select.add(option(key,label));
    select.value=p.role;
    openDialog('Role for '+p.name,'Changing this role updates workspace actions and role-based access immediately. Individual item assignments stay with this person.',
      values=>api('/member-role',{memberId:p.id,previousRole:p.role,role:values.get('role')}));
    const label=element('label','Project role'); label.append(select); fields.append(label);
  }
  form.addEventListener('submit',async event=>{
    event.preventDefault(); const submit=form.querySelector('[type=submit]'); submit.disabled=true;
    try {
      await mutation(new FormData(form)); dialog.close(); status.textContent='Saved.';
      await refresh();
    } catch(error) { $('team-error').textContent=error.message; }
    finally { submit.disabled=false; }
  });
  function switchTo(key,id='') { section=key; focus=id; query=''; render(); }
  function itemButton(item) {
    if (item.kind==='drawing') {
      const a=element('a',item.title); a.href='/api/capstone/v1/client/drawings/'+encodeURIComponent(item.id); a.target='_blank'; a.rel='noopener'; return a;
    }
    return button(item.title,()=>openItem(item),'team-item-link');
  }
  function memberList() {
    const list=element('ul',null,'team-list');
    for (const p of data.members) {
      const li=element('li'), info=element('div'), actions=element('div',null,'actions');
      info.append(element('strong',p.name),element('small',[p.roleLabel,p.email].filter(Boolean).join(' · ')));
      actions.append(button('View paths',()=>switchTo('paths',p.id)));
      if (manager && p.role!=='gc_manager') actions.append(button('Edit role',()=>editRole(p)));
      li.append(info,actions); list.append(li);
    }
    root.append(list);
  }
  function itemList() {
    const search=document.createElement('input'); search.type='search'; search.placeholder='Search titles or types'; search.value=query;
    const label=element('label','Find an item'); label.append(search); root.append(label);
    const list=element('ul',null,'team-list'); root.append(list);
    const draw=()=>{
      query=search.value;
      const rows=data.items.filter(i=>(i.title+' '+kinds[i.kind]).toLowerCase().includes(query.toLowerCase()));
      list.replaceChildren();
      for (const i of rows) {
        const li=element('li'), info=element('div');
        const readers=[i.owner,...i.readers].map(id=>person(id).name);
        info.append(itemButton(i),element('small',kinds[i.kind]+(i.classification==='synthetic'?' · Sample record':'')+' · '+(manager?'Visible to '+readers.join(', '):'Uploaded by '+person(i.owner).name)));
        li.append(info);
        if (manager) li.append(button('Manage access',()=>editItem(i)));
        list.append(li);
      }
      if (!rows.length) list.append(element('li',query?'No matching items.':'No items are available to you yet.'));
    };
    search.addEventListener('input',draw); draw();
  }
  function paths() {
    if (manager) {
      const label=element('label','Show paths for'), select=document.createElement('select');
      select.add(option('','All project members'));
      for (const p of data.members) select.add(option(p.id,p.name+' · '+p.roleLabel));
      select.value=focus; select.addEventListener('change',()=>{focus=select.value;render();});
      label.append(select); root.append(label);
    }
    const pairs=new Map();
    for (const i of data.items) for (const id of i.readers) {
      if (focus && focus!==i.owner && focus!==id) continue;
      const key=i.owner+'/'+id;
      if (!pairs.has(key)) pairs.set(key,{from:person(i.owner),to:person(id),items:[]});
      pairs.get(key).items.push(i);
    }
    root.append(element('p','Each path connects an uploader to someone who can read their work. Expand a path to see the items.','field-help'));
    if (!pairs.size) root.append(element('p','No sharing paths yet. A path appears when another member can read an item.'));
    for (const {from,to,items} of pairs.values()) {
      const details=element('details',null,'team-path'), summary=element('summary');
      const node=p=>{const n=element('span',null,'team-person');n.append(element('strong',p.name),element('small',p.roleLabel));return n;};
      const direction=element('span','→','team-arrow'); direction.setAttribute('aria-label','shared with');
      summary.append(node(from),direction,node(to),element('span',items.length+' '+(items.length===1?'item':'items'),'team-count'));
      const list=element('ul');
      for (const i of items) { const li=element('li'); li.append(itemButton(i)); list.append(li); }
      details.append(summary,list);root.append(details);
    }
  }
  function render() {
    tabs.replaceChildren();root.replaceChildren();
    $('team-heading').textContent=manager?'Members & access':'My access';
    $('team-help').textContent=manager?'Manage project roles and choose who can see each submission, source record, or floor plan.':'Explore your project items and the people you exchange information with.';
    for (const [key,label] of [['members',manager?'Members':'Connections'],['items',manager?'Item access':'My items'],['paths','Sharing paths']]) {
      const b=button(label,()=>switchTo(key));b.setAttribute('aria-pressed',String(key===section));tabs.append(b);
    }
    if (section==='members') memberList();
    if (section==='items') itemList();
    if (section==='paths') paths();
  }
  return {load,clear};
}
