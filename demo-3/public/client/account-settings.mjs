export function createAccountSettings({$,api,element,button,refresh}) {
  const menu=$('account-menu'), status=$('account-status'), list=$('account-projects');
  let route='',version=0,pending=false;
  document.addEventListener('click',event=>{
    if (!menu.contains(event.target) || event.target.closest('.account-dropdown a')) menu.open=false;
  });
  menu.addEventListener('keydown',event=>{
    if (event.key==='Escape') {menu.open=false;menu.querySelector('summary').focus();}
  });

  async function change(action) {
    if (pending) return;
    pending=true;
    const ticket=version;
    status.textContent='Saving…';
    try {
      await api('/account/projects',action);
      // A new document clears draft forms, cached details and in-flight reads
      // belonging to the previous project before the next workspace opens.
      location.replace(location.pathname+location.search+(action.action==='leave'?'#projects':'#workspace'));
      location.reload();
    } catch(error) { if(ticket===version) status.textContent=error.message; }
    finally {pending=false;}
  }
  function projectRow(project) {
    const row=element('li'),desc=element('div'),actions=element('div',null,'actions');
    desc.append(element('strong',project.name),element('small',project.roleLabel+(project.current?' · Current project':'')));
    if (!project.current) actions.append(button('Switch',()=>change({action:'switch',projectId:project.id})));
    actions.append(button('Leave',()=>{
      if (window.confirm('Leave '+project.name+'? You’ll need a new invitation to rejoin.')) change({action:'leave',projectId:project.id});
    },'button-quiet'));
    row.append(desc,actions);return row;
  }
  async function open() {
    const current=location.hash;
    if (route===current && route) return;
    route=current || '#account';
    const ticket=++version;
    status.textContent='Loading your account…';
    try {
      const account=await api('/account');
      if (ticket!==version) return;
      $('profile-form').elements.name.value=account.name;
      $('account-email').value=account.email;
      list.replaceChildren(...account.projects.map(projectRow));
      if (!account.projects.length) list.append(element('li','Join or create a project to open a workspace.'));
      status.textContent='';
      if(current==='#join') { $('join-existing').open=true;$('account-join').elements.inviteCode.focus(); }
      else $(current==='#projects'?'projects-heading':'settings-heading').focus();
    } catch(error) {if(ticket===version) {status.textContent=error.message;route='';}}
  }
  $('profile-form').addEventListener('submit',async event=>{
    event.preventDefault();
    const form=event.currentTarget,submit=form.querySelector('button');
    submit.disabled=true;
    try {
      await api('/account',{name:form.elements.name.value.trim()});
      await refresh();status.textContent='Display name saved.';
    } catch(error) {status.textContent=error.message;}
    finally {submit.disabled=false;}
  });
  for(const [id,action] of [['account-join','join'],['account-create','create']]) {
    let requestId;
    $(id).addEventListener('input',()=>{requestId=undefined;});
    $(id).addEventListener('submit',event=>{
      event.preventDefault();
      if (action==='create') requestId ??= crypto.randomUUID();
      change({action,requestId,...Object.fromEntries(new FormData(event.currentTarget))});
    });
  }
  return {open,close(){
    if (!route) return;
    route='';version++;
    list.replaceChildren();status.textContent='';
    for (const id of ['profile-form','account-join','account-create']) $(id).reset();
  }};
}
