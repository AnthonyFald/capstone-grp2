import {createAccountSettings} from './account-settings.mjs';
import {createTeamPage} from './team.mjs';
import {trades} from './project-roles.mjs';
import {extractFile, extractedDocument} from '../document-extract.mjs';
import {DAILY_REPORT_TEXT_LIMIT, dailyReportFromDocument} from './daily-import.mjs';
import {localDate} from '../board-model.mjs';
import {derivePasswordProof} from './auth.mjs';
import {createQueueList} from './queue-list.mjs';
import {draftFields} from './draft-fields.mjs';

const $ = id => document.getElementById(id);
const apiRoot = '/api/capstone/v1/client';
const staticLanding = location.hostname === 'anthonyfald.github.io' || location.pathname.includes('/demo-3/public/client/');
const hostedWorkspace = 'https://capstone-team2-demo3.capstone-info-492-team-2.workers.dev/client/';
if (staticLanding) {
  for (const link of document.querySelectorAll('a[href="#signin"], a[href="#signup"], a[href="#join"]')) {
    link.href = hostedWorkspace + link.getAttribute('href');
  }
}
const kinds = {
  rfi: {label: 'RFI coordination', description: 'Add a request and the records that may answer it.', placeholder:'East wing flooring requests'},
  meeting: {label: 'Meeting notes', description: 'Add a transcript to prepare decisions, action items, and open questions.', placeholder:'Weekly coordination meeting'},
  daily: {label: 'Daily reports', description: 'Import a report to review progress, delays, and follow-up work.', placeholder:'North building daily reports'}
};
const statuses = {queued:'Waiting', running:'Processing', completed:'Draft ready', failed:'Needs attention', canceled:'Canceled'};
const actions = {
  create_task:'New task', add_subtask:'Related task', link_duplicate:'Link duplicate',
  already_answered:'Answer found', flag_conflict:'Conflict', needs_review:'Needs a decision'
};
const state = {dashboard:null, timer:null, dashboardRequest:0, detailRequest:0, submissionKey:null};
const views = ['home', 'auth', 'workspace', 'account-settings'];
const active = status => status === 'queued' || status === 'running';
const shortDate = value => {
  const date = new Date(value);
  return value && !Number.isNaN(date.getTime()) ? date.toLocaleString(undefined, {dateStyle:'medium', timeStyle:'short'}) : '';
};
const arr = value => Array.isArray(value) ? value : [];

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function button(label, handler, className = 'button-secondary') {
  const node = element('button', label, 'button ' + className);
  node.type = 'button';
  node.addEventListener('click', handler);
  return node;
}
function badge(label, tone) {
  return element('span', label, 'badge ' + tone);
}
function formError(form, message = '') {
  const target = form.querySelector('.form-error');
  target.textContent = message;
  target.hidden = !message;
}
function notice(message = '') {
  $('global-message').textContent = message;
  $('global-message').hidden = !message;
}
function busy(form, pending) {
  const submit = form.querySelector('[type=submit]');
  submit.disabled = pending;
  form.setAttribute('aria-busy', String(pending));
}
async function api(path, body) {
  const response = await fetch(apiRoot + path, {
    credentials:'same-origin', cache:'no-store',
    ...(body === undefined ? {} : {method:'POST', headers:{'Content-Type':'application/json',...(state.dashboard?.project ? {'X-Field-Project':state.dashboard.project.id} : {})}, body:JSON.stringify(body)})
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data || typeof data !== 'object') {
    const error = new Error(data?.error?.message || (typeof data?.error === 'string' ? data.error : 'The workspace did not respond. Try again.'));
    error.status = response.status;
    throw error;
  }
  return data;
}

const pageTitles = {upload:'Upload & queue',reviews:'Reviews',completed:'Completed work',library:'Source records',drawings:'Floor plans',team:'Members & access'};
const pageLinks = [...document.querySelectorAll('[data-page-link]')];
const pageSections = [...document.querySelectorAll('[data-pages]')];
let currentPage = '';
const requestedPage = () => Object.hasOwn(pageTitles,location.hash.slice(1)) ? location.hash.slice(1) : '';

function workspacePage() {
  const {capabilities,runs} = state.dashboard;
  const hasQueue = capabilities?.submit !== false || arr(runs).some(run => run.status!=='completed');
  const page = requestedPage();
  if (page && (page!=='upload' || hasQueue)) return page;
  return hasQueue ? 'upload' : 'library';
}

function showWorkspacePage() {
  const page = workspacePage();
  const changed = page!==currentPage;
  if (changed && currentPage==='team') teamPage.clear();
  if (changed && currentPage==='upload') queueList.reset();
  currentPage = page;
  for (const group of pageSections) group.hidden = !group.dataset.pages.split(' ').includes(page);
  for (const link of pageLinks) {
    const active = link.dataset.pageLink===(page==='drawings' ? 'library' : page);
    if (active) link.setAttribute('aria-current','page');
    else link.removeAttribute('aria-current');
  }
  for (const link of document.querySelectorAll('.library-switch a')) {
    if (link.hash==='#'+page) link.setAttribute('aria-current','page');
    else link.removeAttribute('aria-current');
  }
  document.title = pageTitles[page]+' | '+state.dashboard.project.name+' | Field Office';
  if (changed) {
    const heading = {upload:state.dashboard.capabilities?.submit===false ? 'queue-heading' : 'start-heading',reviews:'runs-heading',completed:'runs-heading',library:'project-records-heading',drawings:'drawing-heading',team:'team-heading'}[page];
    $('runs-heading').textContent = page==='completed' ? 'Completed work' : 'Reviews';
    $(heading).focus({preventScroll:true});
    window.scrollTo(0,0);
  }
}

function currentView() {
  const route = location.hash.slice(1);
  if (state.dashboard && (['account','projects','join'].includes(route) || !state.dashboard.project)) return 'account-settings';
  if (!staticLanding && route==='join') return 'auth';
  if (state.dashboard) return 'workspace';
  if (!staticLanding && (route === 'signin' || route === 'signup' || requestedPage() || ['workspace','account','projects'].includes(route))) return 'auth';
  return 'home';
}
function paintRoute() {
  const selected = currentView();
  for (const id of views) $(id).hidden = selected !== id;
  $('header-signin').hidden = Boolean(state.dashboard);
  $('account-menu').hidden = !state.dashboard;
  if (state.dashboard) {
    const name=state.dashboard.user.name;
    $('account-label').textContent=name;
    $('account-avatar').textContent=name.trim().split(/\s+/).map(part=>part[0]).filter((_,i,parts)=>i===0 || i===parts.length-1).join('').toUpperCase();
  }
  if (selected==='account-settings') accountSettings.open();
  else accountSettings.close();
  $('workspace-nav').hidden = !state.dashboard?.project;
  if (selected!=='workspace') {
    teamPage.clear();
    currentPage = '';
    document.title = selected==='account-settings' ? 'Account settings | Field Office' : 'Field Office';
  }
  if (selected === 'auth') {
    const joining = location.hash === '#join';
    const signup = location.hash === '#signup';
    const signedIn = Boolean(state.dashboard);
    $('auth-heading').textContent = joining ? 'Join with an invitation code' : signup ? 'Create an account' : 'Sign in';
    $('auth-intro').textContent = joining ? 'Use the email your project manager invited. Your code sets your project and role.' :
      signup ? 'Create your account and start a project.' : 'Enter your details to access your project.';
    $('join-session').hidden = !(joining && signedIn);
    if (joining && signedIn) $('join-session').textContent = 'You are signed in as '+state.dashboard.user.email+'. Sign out to use an invitation for a new account.';
    $('signin-form').hidden = signup || joining;
    $('signup-form').hidden = signedIn || !(signup || joining);
    syncSignup();
    for (const [id, selectedTab] of [['signin-tab', !signup && !joining], ['signup-tab', signup], ['join-tab', joining]]) {
      if (selectedTab) $(id).setAttribute('aria-current', 'page');
      else $(id).removeAttribute('aria-current');
    }
  }
  if (selected === 'workspace') {
    showWorkspacePage();
    paintDashboard();
  }
  scheduleRefresh();
}
document.querySelector('.skip').addEventListener('click',event => {
  event.preventDefault();
  $('main').focus();
});
function navigate(route) {
  if (location.hash === '#' + route) paintRoute();
  else location.hash = route;
}
async function refreshDashboard({quiet = false} = {}) {
  const requestId = ++state.dashboardRequest;
  try {
    const data = await api('/dashboard');
    if (requestId !== state.dashboardRequest) return;
    if (!data.user || !Object.hasOwn(data,'project')) throw Error('The workspace returned an incomplete session.');
    if (state.dashboard && state.dashboard.project?.id!==data.project?.id) {
      location.reload();
      return;
    }
    state.dashboard = data;
    if (!quiet) notice();
  } catch (error) {
    if (requestId !== state.dashboardRequest) return;
    if (error.status === 401) {
      const hadSession = Boolean(state.dashboard);
      state.dashboard = null;
      if (hadSession) {
        queueList.reset();
        for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
        notice('Your session ended. Sign in again to continue.');
        navigate('signin');
      }
    } else if (!quiet) notice(error.message);
  }
  if (requestId !== state.dashboardRequest) return;
  paintRoute();
}
function scheduleRefresh() {
  clearTimeout(state.timer);
  if (document.hidden || currentView() !== 'workspace' ) return;
  const processing = arr(state.dashboard?.runs).some(run => active(run.status));
  if (processing || currentPage==='team') state.timer = setTimeout(() => refreshDashboard({quiet:true}), processing ? 12000 : 30000);
}
function authForm(form, path, payload) {
  form.addEventListener('submit', async event => {
    event.preventDefault();
    formError(form);
    busy(form, true);
    try {
      const {password, ...fields} = payload(new FormData(form));
      const passwordProof = await derivePasswordProof(fields.email, password);
      await api(path, {...fields, passwordProof});
      form.reset();
      syncSignup();
      await refreshDashboard();
      if (state.dashboard) navigate(requestedPage() || 'workspace');
      else formError(form, 'Sign-in could not be confirmed. Please try again.');
    } catch (error) {
      formError(form, error.message);
    } finally {
      busy(form, false);
    }
  });
}
const signupForm = $('signup-form');
for (const [key,label] of Object.entries(trades)) signupForm.elements.role.add(new Option(label,key));
function syncSignup() {
  const controls = signupForm.elements;
  const family = controls.role.value;
  const joining = location.hash==='#join';
  $('signup-role-field').hidden = joining;
  controls.role.disabled = joining;
  $('signup-action').textContent = joining ? 'Join project' : 'Create account';
  $('role-help').textContent = joining ? 'Your invitation determines your role and project permissions.' :
    family === 'gc' ? 'Start a new project as GC manager. To join an existing project, choose Join with code.' : 'Start a separate workspace in this role. To work on your GC’s project, choose Join with code.';
  $('project-name-field').hidden = joining;
  controls.projectName.disabled = joining;
  controls.projectName.required = !joining;
  $('invite-code-field').hidden = !joining;
  controls.inviteCode.disabled = !joining;
  controls.inviteCode.required = joining;
  $('trade-field').hidden = family !== 'sub' || joining;
  controls.trade.disabled = $('trade-field').hidden;
}
signupForm.elements.role.addEventListener('change', syncSignup);
authForm($('signin-form'), '/login', form => ({email:String(form.get('email')).trim(),password:form.get('password')}));
authForm(signupForm, '/signup', form => ({
  name:String(form.get('name')).trim(),email:String(form.get('email')).trim(),password:form.get('password'),
  ...(form.has('inviteCode') ? {inviteCode:String(form.get('inviteCode')).trim()} :
    {role:form.get('role'),projectName:String(form.get('projectName')).trim(),trade:String(form.get('trade') || '').trim()})
}));
$('signout').addEventListener('click', async () => {
  $('signout').disabled = true;
  ++state.dashboardRequest;
  try {
    await api('/logout', {});
    $('account-menu').open=false;
    state.dashboard = null;
    queueList.reset();
    reviewKinds.reviews = reviewKinds.completed = 'all';
    for (const id of ['runs','queued-runs','stopped-runs']) $(id).replaceChildren();
    $('board-list').replaceChildren();
    $('shared-board-list').replaceChildren();
    $('guidance-lists').replaceChildren();
    $('project-record-groups').replaceChildren();
    $('library-search').value = '';
    $('library-kind').value = '';
    $('result-body').replaceChildren();
    notice('Signed out.');
    navigate(location.hash==='#join' ? 'join' : 'home');
  } catch (error) {
    notice(error.message);
  } finally {
    $('signout').disabled = false;
  }
});

const accountSettings = createAccountSettings({$,api,element,button,refresh:()=>refreshDashboard()});
const teamPage = createTeamPage({$,api,element,button,refresh:()=>refreshDashboard(),openItem:item=>
  ['rfi','daily','meeting'].includes(item.kind) ? openRun(item.id) : openProjectRecord(item.id)});
const roleNames = {gc:'General contractor', sub:'Subcontractor', architect:'Architect'};
function paintDashboard() {
  const {user, project, capabilities, runner, runs, board, sharedBoard, guidance, projectRecords} = state.dashboard;
  $('team-link').textContent = capabilities?.invite ? 'Members & access' : 'My access';
  if (currentPage==='team') teamPage.load(state.dashboard);
  const canSubmit = capabilities?.submit !== false;
  $('project-role').textContent = [user.roleLabel || roleNames[user.role], user.trade!==user.roleLabel ? user.trade : ''].filter(Boolean).join(' · ');
  $('project-heading').textContent = project.name;
  $('rename-project').hidden = !capabilities?.invite;
  $('drawing-upload').hidden = !(capabilities?.invite || user.role === 'architect');
  if (currentPage==='drawings') {
    const drawings = arr(state.dashboard.drawings);
    $('drawing-list').replaceChildren(...drawings.map(drawing => {
      const item = element('li', null, 'run-row');
      const link = drawingLink(drawing);
      item.append(link, element('span', (drawing.size / 1048576).toFixed(1) + ' MB', 'field-help'));
      return item;
    }));
    if (!drawings.length) $('drawing-list').append(element('li','No drawings uploaded yet.'));
  }
  $('workspace-intro').textContent = user.name;
  $('invite-button').hidden = !capabilities?.invite;
  $('start-workflows').hidden = !canSubmit;
  $('processing-queue').hidden = !canSubmit && !arr(runs).length;
  pageLinks.find(link => link.dataset.pageLink==='upload').hidden = !canSubmit && !arr(runs).some(run => run.status!=='completed');
  const available = runner?.online === true;
  $('runner-status').className = 'badge ' + (available ? 'online' : 'waiting');
  $('runner-status').textContent = available ? 'Review service online' : 'Review service offline';
  const waiting = arr(runs).filter(run => active(run.status));
  $('nav-queue-count').textContent = waiting.length;
  const paused = state.dashboard.queuePaused;
  const toggle = $('queue-toggle');
  toggle.hidden = !capabilities?.invite;
  toggle.textContent = paused ? 'Resume processing' : 'Pause processing';
  toggle.disabled = queueBusy;
  const running = waiting.filter(run => run.status === 'running').length;
  $('queue-summary').textContent = paused ? 'Project processing is paused. ' + waiting.length + ' waiting.' : waiting.length
    ? [running + ' processing', (waiting.length - running) + ' waiting', available ? '' : 'Waiting submissions resume when the service is online.'].filter(Boolean).join(' · ')
    : 'No submissions are waiting or processing.';
  const ordered = waiting.sort((a,b) => Number(b.status==='running') - Number(a.status==='running') || ((a.slot || a.createdAt) < (b.slot || b.createdAt) ? -1 : 1));
  if (currentPage==='upload') queueList.render(ordered, Boolean(capabilities?.invite), queueBusy);
  const stopped = arr(runs).filter(run => !active(run.status) && run.status !== 'completed');
  $('stopped-submissions').hidden = !stopped.length;
  $('stopped-runs').replaceChildren(...stopped.map(runRow));
  if (currentPage==='completed') {
    for (const [records, section, list] of [[board, 'project-board', 'board-list'], [sharedBoard, 'shared-board', 'shared-board-list']]) {
      const tasks = arr(records?.tasks);
      $(section).hidden = !tasks.length;
      $(list).replaceChildren(...tasks.map(task => {
        const item = element('li');
        item.append(workflowLabel('rfi'),element('strong', task.title), element('span', [task.type === 'group' ? 'Task group' : (task.status === 'resolved' ? 'Reviewed answer' : 'Open task'), task.requirement].filter(Boolean).join(' · ')));
        return item;
      }));
    }
    paintSavedGuidance(guidance);
  }
  if (currentPage==='library') paintProjectRecords(projectRecords, capabilities);
  if ($('intake-dialog').open) syncGuidanceOption();
  paintRuns();
}

const recordTypes = {document:'Construction documents', task:'Tasks', milestone:'Schedule milestones'};
function drawingLink(drawing) {
  const link = element('a', drawing.filename);
  link.href = apiRoot + '/drawings/' + encodeURIComponent(drawing.id);
  link.target = '_blank';
  link.rel = 'noopener';
  return link;
}

function appendSheetReferences(root, text) {
  const sheetNumbers = new Set(String(text).toUpperCase().match(/\b[A-Z]{1,3}\d*[.-]\d+(?:\.\d+)?\b/g));
  const matches = arr(state.dashboard?.drawings).filter(drawing => {
    const sheet = drawing.filename.toUpperCase().match(/^[A-Z]{1,3}\d*[.-]\d+(?:\.\d+)?/);
    return sheet && sheetNumbers.has(sheet[0]);
  });
  if (!matches.length) return;
  const list = element('ul','', 'board-list');
  for (const drawing of matches) {
    const item = element('li');
    item.append(drawingLink(drawing));
    list.append(item);
  }
  root.append(element('h3','Referenced floor plans'),list);
}

$('rename-project').addEventListener('click', async () => {
  const name = window.prompt('Project name', state.dashboard.project.name)?.trim();
  if (!name || name === state.dashboard.project.name) return;
  try {
    await api('/project-name', {name});
    await refreshDashboard();
  } catch (error) { notice(error.message); }
});

$('drawing-files').addEventListener('change', async event => {
  const input = event.target, files = Array.from(input.files);
  const status = $('drawing-status'), errors = [];
  let added = 0, existing = 0;
  input.disabled = true;
  try {
    for (const file of files) {
      status.textContent = 'Uploading ' + file.name;
      try {
        if (file.size > 5 * 1024 * 1024) throw Error('Maximum file size is 5 MB.');
        const response = await fetch(apiRoot + '/drawings?filename=' + encodeURIComponent(file.name), {
          method:'POST', credentials:'same-origin', headers:{'Content-Type':'application/pdf'}, body:file
        });
        const data = await response.json();
        if (!response.ok) throw Error(data.error?.message || 'Upload failed.');
        if (data.existing) existing++;
        else added++;
      } catch (error) { errors.push(file.name + ' (' + error.message + ')'); }
    }
    await refreshDashboard({quiet:true});
    status.textContent = [added + ' uploaded.', existing && existing + ' already saved.', ...errors].filter(Boolean).join(' ');
  } finally { input.disabled = false; input.value = ''; }
});
function projectDate(value) {
  return new Date(value + 'T00:00:00Z').toLocaleDateString(undefined, {dateStyle:'medium', timeZone:'UTC'});
}

function paintProjectRecords(records, capabilities) {
  $('add-project-record').hidden = !(capabilities?.addDocument || capabilities?.plan);
  const all = arr(records);
  const query = $('library-search').value.trim().toLowerCase();
  const kindFilter = $('library-kind').value;
  const matching = all.filter(row => (!kindFilter || row.kind === kindFilter) && row.title.toLowerCase().includes(query));
  const filtered = Boolean(query || kindFilter);
  $('library-count').textContent = filtered ? matching.length + ' of ' + all.length + ' records' : all.length + (all.length === 1 ? ' record' : ' records');
  const groups = [];
  for (const [kind, title] of Object.entries(recordTypes)) {
    const rows = matching.filter(row => row.kind === kind);
    if (filtered && !rows.length) continue;
    const section = element('section', null, 'guidance-list');
    if (kind === 'milestone') rows.sort((a, b) => a.scheduledFor.localeCompare(b.scheduledFor));
    const list = element('ul', null, 'board-list');
    for (const row of rows) {
      const info = element('div');
      const context = [row.scheduledFor && projectDate(row.scheduledFor), row.author, row.visibility === 'restricted' && 'Restricted', row.dataClassification === 'synthetic' && 'Sample record'];
      const prefix = row.kind === 'document' && /^(RFI|DR|MT)-\d+\b/i.exec(row.title);
      if (prefix) info.append(workflowLabel({RFI:'rfi',DR:'daily',MT:'meeting'}[prefix[1].toUpperCase()]));
      info.append(element('strong', row.title), element('span', context.filter(Boolean).join(' · ')));
      const item = element('li', null, 'run-row');
      const open = button('Open', () => openProjectRecord(row.id), 'button-quiet');
      open.setAttribute('aria-label', 'Open ' + row.title);
      item.append(info, open);
      list.append(item);
    }
    section.append(element('h3', title + ' (' + rows.length + ')'), rows.length ? list : element('p', 'Nothing added yet.', 'field-help'));
    groups.push(section);
  }
  if (!groups.length) groups.push(element('p', 'No matching records.', 'field-help'));
  $('project-record-groups').replaceChildren(...groups);
}

function filterLibrary() {
  if (state.dashboard) paintProjectRecords(state.dashboard.projectRecords, state.dashboard.capabilities);
  $('project-record-groups').scrollTop = 0;
}
$('library-search').addEventListener('input', filterLibrary);
$('library-kind').addEventListener('change', filterLibrary);

async function openProjectRecord(id) {
  const requestId = ++state.detailRequest;
  const dialog = $('result-dialog'), root = $('result-body');
  $('result-heading').textContent = 'Project record';
  $('result-kicker').textContent = 'PROJECT LIBRARY';
  root.replaceChildren(element('p', 'Loading project record…', 'result-summary'));
  if (!dialog.open) dialog.showModal();
  try {
    const {record} = await api(`/project-records/${encodeURIComponent(id)}`);
    if (requestId !== state.detailRequest || !dialog.open) return;
    $('result-heading').textContent = record.title;
    const context = [record.scheduledFor && projectDate(record.scheduledFor), record.author, record.visibility === 'restricted' && 'Restricted'];
    root.replaceChildren(element('p', context.filter(Boolean).join(' · '), 'field-help'), element('p', record.details, 'result-summary'));
      appendSheetReferences(root, record.title + ' ' + record.details);
  } catch (error) {
    if (requestId === state.detailRequest && dialog.open) root.replaceChildren(element('p', error.message, 'form-error'));
  }
}

const projectRecordForm = $('project-record-form');
const projectRecordFile = $('project-record-import').querySelector('input');
const projectRecordStatus = $('project-record-import-status');
const projectRecordDialog = $('project-record-dialog');
let projectImport = null;
let projectSubmission = null;
function cancelProjectImport() {
  if (projectImport) {
    projectImport.abort();
    projectImport = null;
    busy(projectRecordForm, false);
  }
  projectRecordFile.value = '';
  projectRecordStatus.hidden = true;
}
function syncProjectRecordForm() {
  const fields = projectRecordForm.elements;
  const isDocument = fields.kind.value === 'document';
  const needsPermission = fields.dataClassification.value === 'authorized';
  $('project-record-date').hidden = isDocument;
  fields.scheduledFor.disabled = isDocument;
  fields.scheduledFor.required = fields.kind.value === 'milestone';
  fields.details.maxLength = isDocument ? 30000 : 2000;
  $('project-record-import').hidden = !isDocument;
  $('project-record-authorization').hidden = !needsPermission;
  fields.authorized.required = needsPermission;
  fields.authorized.disabled = !needsPermission;
}
$('add-project-record').addEventListener('click', () => {
  const permissions = state.dashboard?.capabilities;
  if (!(permissions?.addDocument || permissions?.plan)) return;
  const fields = projectRecordForm.elements;
  projectRecordForm.reset();
  for (const option of fields.kind.options) option.disabled = option.value === 'document' ? !permissions.addDocument : !permissions.plan;
  fields.kind.value = permissions.addDocument ? 'document' : 'task';
  $('project-record-visibility').hidden = !permissions.addRestricted;
  cancelProjectImport();
  syncProjectRecordForm();
  formError(projectRecordForm);
  projectRecordDialog.showModal();
});
projectRecordForm.elements.kind.addEventListener('change', () => {
  cancelProjectImport();
  syncProjectRecordForm();
});
projectRecordForm.elements.dataClassification.addEventListener('change', syncProjectRecordForm);
projectRecordDialog.addEventListener('close', () => {
  cancelProjectImport();
  projectSubmission = null;
  projectRecordForm.reset();
  formError(projectRecordForm);
});
projectRecordFile.addEventListener('change', async () => {
  const file = projectRecordFile.files[0];
  if (!file) return;
  cancelProjectImport();
  const controller = new AbortController();
  projectImport = controller;
  projectRecordStatus.hidden = false;
  busy(projectRecordForm, true);
  formError(projectRecordForm);
  try {
    const result = await extractFile(file, {signal:controller.signal, onStatus:text => {projectRecordStatus.textContent = text;}});
    if (controller.signal.aborted) return;
    const fields = projectRecordForm.elements;
    fields.details.value = result.text;
    if (!fields.title.value.trim()) fields.title.value = file.name.replace(/\.[^.]+$/, '').slice(0, 160);
    projectRecordStatus.textContent = ['Text imported. Review it before saving.', ...result.warnings].join(' ');
  } catch (error) {
    if (!controller.signal.aborted) projectRecordStatus.textContent = error.message;
  } finally {
    if (projectImport === controller) {
      projectImport = null;
      busy(projectRecordForm, false);
    }
  }
});
projectRecordForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (projectImport) return;
  formError(projectRecordForm);
  busy(projectRecordForm, true);
  const values = new FormData(projectRecordForm);
  const fields = ['kind','title','details','dataClassification','visibility','scheduledFor'];
  try {
    const record = Object.fromEntries(fields.map(key => [key,values.get(key)]));
    const content = JSON.stringify(record);
    if (projectSubmission?.content !== content) projectSubmission = {content,id:crypto.randomUUID()};
    await api('/project-records', {...record,clientRequestId:projectSubmission.id});
    projectRecordDialog.close();
    await refreshDashboard({quiet:true});
    notice('Project record saved.');
  } catch (error) {
    formError(projectRecordForm, error.message);
  } finally {
    busy(projectRecordForm, false);
  }
});

function paintSavedGuidance(guidance) {
  const scopes = [['private', 'Standard review history'], ['shared', 'Coordination history']];
  const groups = [];
  for (const [scope, heading] of scopes) {
    const instructions = arr(guidance?.[scope]);
    if (!instructions.length) continue;
    const group = element('div', null, 'guidance-list');
    const list = element('ul', null, 'board-list');
    for (const instruction of instructions) {
      const row = element('li');
      const archive = button('Archive', async () => {
        archive.disabled = true;
        try {
          await api(`/guidance/${encodeURIComponent(instruction.id)}/archive`, {});
          await refreshDashboard({quiet:true});
          notice('Guidance archived for future reviews.');
        } catch (error) {
          notice(error.message);
        } finally {
          archive.disabled = false;
        }
      }, 'button-quiet');
      row.append(element('span', instruction.text), archive);
      list.append(row);
    }
    group.append(element('h3', heading), list);
    groups.push(group);
  }
  $('saved-guidance').hidden = !groups.length;
  $('guidance-lists').replaceChildren(...groups);
}
let queueBusy = false;
const queueList = createQueueList({$,runRow,manageQueue});

async function manageQueue(command) {
  if (queueBusy) return;
  queueBusy = true;
  paintDashboard();
  try {
    await api('/queue-control',command);
    notice();
  } catch (error) {
    notice(error.message);
  } finally {
    await refreshDashboard({quiet:true});
    queueBusy = false;
    if (state.dashboard) paintDashboard();
  }
}

$('queue-toggle').addEventListener('click', () => {
  const paused = state.dashboard.queuePaused;
  if (!paused && !window.confirm('Pause processing for this project? Any active drafts will restart from the beginning when you resume.')) return;
  manageQueue({action:paused ? 'resume' : 'pause'});
});
const reviewTabs = [...$('review-tabs').querySelectorAll('[role="tab"]')];
const reviewKinds = {reviews:'all',completed:'all'};

function draftStatus(run) {
  if (run.acceptedAt) return 'Accepted';
  if (run.changesRequested) return 'Changes requested';
  return statuses[run.status] || 'Pending';
}

function runRow(run) {
  const row = element('article', null, 'run-row');
  const heading = element('div');
  const scope = run.guidanceScope==='shared' ? 'Coordination history' : '';
  const submitter = typeof run.submittedBy === 'string' ? run.submittedBy : run.submittedBy?.name;
  heading.append(workflowLabel(run.kind),element('h3', run.title), element('p', [submitter, scope, shortDate(run.acceptedAt || run.completedAt || run.createdAt)].filter(Boolean).join(' · ')));
  const controls = element('div', null, 'actions');
  const label = run.status === 'completed' ? (run.acceptedAt ? 'View document' : 'Open draft') : 'View status';
  if (active(run.status)) {
    const status = button(statuses[run.status], () => openRun(run.id), 'queue-status badge ' + run.status);
    status.title = 'View status for ' + run.title;
    status.setAttribute('aria-label', statuses[run.status] + '. ' + status.title);
    controls.append(status);
  } else controls.append(badge(draftStatus(run), run.changesRequested && !run.acceptedAt ? 'waiting' : run.status), button(label, () => openRun(run.id), 'button-quiet'));
  row.append(heading, controls);
  return row;
}

function paintRuns() {
  const processed = arr(state.dashboard?.runs).filter(run => run.status==='completed');
  const acceptedCount = processed.filter(run => run.acceptedAt).length;
  $('nav-completed-count').textContent = acceptedCount;
  $('nav-review-count').textContent = processed.length-acceptedCount;
  if (!(currentPage in reviewKinds)) return;
  const archive = currentPage==='completed';
  const selectedReviewKind = reviewKinds[currentPage];
  const date = run => run.acceptedAt || run.completedAt || run.createdAt;
  const completed = processed.filter(run => Boolean(run.acceptedAt)===archive)
    .sort((a,b) => date(b).localeCompare(date(a)) || b.id.localeCompare(a.id));
  const matches = completed.filter(run => selectedReviewKind==='all' || run.kind===selectedReviewKind);
  $('runs-description').textContent = archive ? 'Reopen accepted documents, check their sources, and find tasks saved from RFI reviews below.' :
    'Check the sources, edit a draft, and record your decision. Accepted documents move to Completed.';
  for (const tab of reviewTabs) {
    const kind = tab.dataset.reviewKind;
    const selected = selectedReviewKind === kind;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    tab.querySelector('span').textContent = kind === 'all' ? completed.length : completed.filter(run => run.kind === kind).length;
  }
  const counts = $('review-counts');
  counts.hidden = !matches.length;
  counts.textContent = matches.length + (archive ? ' accepted' : ' awaiting acceptance') + ' · Newest first';
  const panel = $('runs');
  panel.setAttribute('aria-labelledby','tab-'+selectedReviewKind);
  panel.replaceChildren(...matches.map(runRow));
  if (!matches.length) panel.append(element('p', archive ? 'No accepted documents in this view yet.' :
    'No drafts in this view. New drafts appear here when processing finishes.', 'field-help'));
}

for (const [i,tab] of reviewTabs.entries()) {
  tab.addEventListener('click', () => {
    reviewKinds[currentPage] = tab.dataset.reviewKind;
    paintRuns();
  });
  tab.addEventListener('keydown', event => {
    const next = {ArrowRight:(i+1)%reviewTabs.length,ArrowLeft:(i+reviewTabs.length-1)%reviewTabs.length,Home:0,End:reviewTabs.length-1}[event.key];
    if (next === undefined) return;
    event.preventDefault();
    reviewTabs[next].focus();
    reviewTabs[next].click();
  });
}
function workflowLabel(kind) {
  const label = element('span', kinds[kind]?.label || 'Review', 'workflow-label');
  label.dataset.workflow = kind;
  return label;
}
$('refresh').addEventListener('click', () => refreshDashboard());

const runForm = $('run-form');
let workflowImport = null;
let dailyDocument = false;

function cancelWorkflowImport() {
  workflowImport?.abort();
  workflowImport = null;
  $('workflow-file').value = '';
  $('workflow-file').disabled = false;
  $('workflow-file-status').hidden = true;
}
function syncDailyFormat() {
  const controls = runForm.elements;
  const daily = controls.kind.value === 'daily';
  const showDocument = daily && dailyDocument;
  $('daily-field').hidden = !daily || showDocument;
  controls.reportText.required = daily && !showDocument;
  controls.reportText.disabled = !daily || showDocument;
  $('daily-document-field').hidden = !showDocument;
  $('daily-document-field').disabled = !showDocument;
}
function showDailyTextLimit() {
  const length = runForm.elements.reportExcerpt.value.length;
  $('daily-text-note').textContent = length > DAILY_REPORT_TEXT_LIMIT
    ? `${length.toLocaleString()} characters. Select the relevant excerpt and shorten it to 5,000 characters before submitting.`
    : '';
}
function syncKind() {
  cancelWorkflowImport();
  const controls = runForm.elements;
  const kind = controls.kind.value;
  $('intake-heading').textContent = kinds[kind].label;
  $('intake-description').textContent = kinds[kind].description;
  controls.title.placeholder = 'e.g. ' + kinds[kind].placeholder;
  $('documents').hidden = kind !== 'rfi';
  $('add-document').hidden = kind !== 'rfi';
  if (kind === 'rfi' && !$('documents').children.length) addRecord();
  for (const fieldset of $('documents').children) fieldset.disabled = kind !== 'rfi';
  $('transcript-field').hidden = kind !== 'meeting';
  controls.transcript.required = kind === 'meeting';
  controls.transcript.disabled = kind !== 'meeting';
  syncDailyFormat();
  $('text-file-field').hidden = kind === 'rfi';
  $('workflow-file-label').textContent = kind === 'daily' ? 'Import PDF, Word, or JSON' : 'Import transcript';
  $('workflow-file').accept = kind === 'daily' ? '.pdf,.docx,.json' : '.txt,.pdf,.docx';
  syncGuidanceOption();
}
function syncGuidanceOption() {
  const controls = runForm.elements;
  const shared = !controls.shared.disabled && controls.shared.checked;
  const scope = shared ? 'shared' : 'private';
  const count = arr(state.dashboard?.guidance?.[scope]).length;
  const available = controls.kind.value === 'rfi' && count > 0;
  const choice = controls.useGuidance;
  if (!available || choice.dataset.scope !== scope) choice.checked = false;
  choice.dataset.scope = scope;
  choice.disabled = !available;
  $('use-guidance-field').hidden = !available;
  $('use-guidance-note').textContent = available ? `${count} saved ${count === 1 ? 'instruction' : 'instructions'} for ${shared ? 'coordination history' : 'standard history'}.` : '';
}
function syncClassification() {
  const authorized = runForm.elements.dataClassification.value === 'authorized';
  $('authorization-field').hidden = !authorized;
  runForm.elements.authorized.required = authorized;
  runForm.elements.authorized.disabled = !authorized;
}
function renumber() {
  for (const [index, record] of Array.from($('documents').children).entries()) {
    record.querySelector('legend').textContent = 'Record ' + (index + 1);
    record.querySelector('.remove-record').hidden = $('documents').children.length < 2;
  }
  $('add-document').disabled = $('documents').children.length >= 12;
}
function addRecord() {
  if ($('documents').children.length >= 12) return;
  const record = $('document-template').content.firstElementChild.cloneNode(true);
  record.dataset.recordId = crypto.randomUUID();
  const field = name => record.querySelector(`[data-field="${name}"]`);
  field('issuedAt').value = localDate();
  const syncRecord = () => {
    const reference = field('kind').value === 'reference';
    record.querySelector('.reference-options').hidden = !reference;
    field('approval').disabled = !reference;
    field('current').disabled = !reference;
  };
  field('kind').addEventListener('change', syncRecord);
  syncRecord();
  const file = record.querySelector('[type=file]');
  const status = record.querySelector('.import-status');
  file.addEventListener('change', async () => {
    const selected = file.files[0];
    if (!selected) return;
    file.disabled = true;
    try {
      const parsed = await extractFile(selected, {onStatus:message => { status.textContent = message; }});
      if (!record.isConnected) return;
      const input = extractedDocument(selected, parsed, record.dataset.recordId);
      field('title').value = input.title.slice(0,160);
      field('text').value = input.text;
      field('approval').value = 'informal';
      field('current').checked = false;
      field('revision').value = 'Unverified';
      status.textContent = ['Text imported. Check the excerpt, revision, and date.', ...arr(parsed.warnings)].join(' ');
    } catch (error) {
      status.textContent = error.message;
    } finally {
      file.value = '';
      file.disabled = false;
    }
  });
  record.querySelector('.remove-record').addEventListener('click', () => { record.remove(); renumber(); });
  $('documents').append(record);
  renumber();
}
function openIntake(kind) {
  if (!state.dashboard || state.dashboard.capabilities?.submit === false) return;
  runForm.reset();
  dailyDocument = false;
  runForm.elements.kind.value = kind;
  state.submissionKey = null;
  formError(runForm);
  $('documents').replaceChildren();
  $('share-field').hidden = !state.dashboard?.capabilities?.share;
  runForm.elements.shared.disabled = $('share-field').hidden;
  $('intake-note').textContent = state.dashboard?.runner?.online ? '' : 'This review will start when processing resumes.';
  syncKind();
  syncClassification();
  $('intake-dialog').showModal();
}
for (const control of document.querySelectorAll('[data-workflow]')) {
  control.addEventListener('click', () => openIntake(control.dataset.workflow));
}
$('add-document').addEventListener('click', () => addRecord());
runForm.elements.kind.addEventListener('change', syncKind);
runForm.elements.dataClassification.addEventListener('change', syncClassification);
runForm.elements.shared.addEventListener('change', syncGuidanceOption);
$('intake-dialog').addEventListener('close', cancelWorkflowImport);
runForm.elements.reportExcerpt.addEventListener('input', showDailyTextLimit);
$('use-daily-json').addEventListener('click', () => {
  cancelWorkflowImport();
  dailyDocument = false;
  syncDailyFormat();
  formError(runForm);
  runForm.elements.reportText.focus();
});
$('workflow-file').addEventListener('change', async event => {
  const input = event.currentTarget;
  const file = input.files[0];
  if (!file) return;
  const controls = runForm.elements;
  const kind = controls.kind.value;
  const documentReport = kind === 'daily' && /\.(pdf|docx)$/i.test(file.name);
  const target = kind === 'daily' ? (documentReport ? controls.reportExcerpt : controls.reportText) : controls.transcript;
  const status = $('workflow-file-status');
  const request = new AbortController();
  workflowImport = request;
  const showStatus = message => {
    if (workflowImport !== request) return;
    status.textContent = message;
    status.hidden = !message;
  };
  input.disabled = true;
  try {
    let content, warnings = [];
    if (kind === 'daily' && !documentReport) {
      if (!/\.json$/i.test(file.name)) throw Error('Choose a PDF, DOCX, or JSON file.');
      if (file.size > 180000) throw Error('Choose a JSON file under 180 KB.');
      content = await file.text();
    } else {
      const extracted = await extractFile(file, {signal:request.signal,onStatus:showStatus});
      content = extracted.text;
      warnings = arr(extracted.warnings);
    }
    if (!content.trim() || content.includes('\0') || (!documentReport && content.length > target.maxLength)) {
      throw Error('Choose a readable file within the form’s character limit.');
    }
    if (request.signal.aborted || !$('intake-dialog').open) return;
    target.value = content;
    if (kind === 'daily') {
      dailyDocument = documentReport;
      syncDailyFormat();
      if (documentReport) {
        controls.reportId.value = '';
        controls.reportDate.value = '';
        controls.reportArea.value = '';
        showDailyTextLimit();
        controls.reportId.focus();
      }
    }
    if (!controls.title.value.trim()) controls.title.value = file.name.replace(/\.[^.]+$/, '').slice(0, 120);
    formError(runForm);
    showStatus([documentReport ? 'Text extracted. Confirm the report details before adding this review.' : 'Imported. Check the text before adding this review.', ...warnings].join(' '));
  } catch (error) {
    if (!request.signal.aborted && $('intake-dialog').open) {
      showStatus('');
      formError(runForm, error.message);
    }
  } finally {
    if (workflowImport === request) {
      workflowImport = null;
      input.value = '';
      input.disabled = false;
    }
  }
});
function runPayload() {
  const values = new FormData(runForm);
  const title = String(values.get('title')).trim();
  if (!title) throw Error('Enter a review name.');
  const kind = values.get('kind');
  let payload;
  if (kind === 'meeting') {
    const transcript = String(values.get('transcript')).trim();
    if (!transcript) throw Error('Add the meeting transcript.');
    payload = {transcript};
  } else if (kind === 'daily') {
    if (workflowImport) throw Error('Wait for the report file to finish importing.');
    let reports;
    if (dailyDocument) {
      reports = [dailyReportFromDocument({
        id:values.get('reportId'), date:values.get('reportDate'), area:values.get('reportArea'), text:values.get('reportExcerpt')
      })];
    } else {
      let parsed;
      try { parsed = JSON.parse(String(values.get('reportText'))); } catch { throw Error('Use a JSON array of daily reports, or a JSON object with a reports array.'); }
      reports = Array.isArray(parsed) ? parsed : parsed?.reports;
    }
    if (!Array.isArray(reports) || !reports.length || reports.length > 30) throw Error('Include 1 to 30 daily reports.');
    payload = {reports};
  } else {
    const documents = Array.from($('documents').children, record => {
      const field = name => record.querySelector(`[data-field="${name}"]`);
      const value = name => field(name).value.trim();
      const reference = value('kind') === 'reference';
      const document = {id:record.dataset.recordId,title:value('title'),kind:value('kind'),revision:value('revision'),issuedAt:value('issuedAt'),approval:reference ? value('approval') : 'informal',current:reference && field('current').checked,text:value('text')};
      if (!document.title || !document.text || !document.revision) throw Error('Give each record a name, revision, and text.');
      return document;
    });
    if (!documents.some(document => document.kind === 'request')) throw Error('Add at least one RFI or question.');
    if (documents.reduce((sum, document) => sum + document.text.length, 0) > 30000) throw Error('Keep all record text under 30,000 characters.');
    payload = {mode:'consolidation',documents};
  }
  const dataClassification = values.get('dataClassification');
  if (dataClassification === 'authorized' && values.get('authorized') !== 'on') throw Error('Confirm you have permission to process these records.');
  return {
    title, kind, payload, dataClassification, shared:values.get('shared') === 'on',
    ...(kind === 'rfi' && values.get('useGuidance') === 'on' ? {useGuidance:true} : {})
  };
}
runForm.addEventListener('submit', async event => {
  event.preventDefault();
  formError(runForm);
  busy(runForm, true);
  try {
    const input = runPayload();
    const content = JSON.stringify(input);
    if (state.submissionKey?.content !== content) state.submissionKey = {content,id:crypto.randomUUID()};
    await api('/runs', {...input,clientRequestId:state.submissionKey.id});
    $('intake-dialog').close();
    runForm.reset();
    $('documents').replaceChildren();
    state.submissionKey = null;
    await refreshDashboard();
    notice('Review added to the queue.');
  } catch (error) {
    formError(runForm, error.message);
  } finally {
    busy(runForm, false);
  }
});

function addEvidence(item, label, quotes) {
  if (!quotes.length) return;
  const details = element('details', null, 'sources');
  details.append(element('summary', label));
  for (const quote of quotes) details.append(element('blockquote', quote));
  item.append(details);
}
function outputItem({title, action, description, supporting, evidence}) {
  const item = element('article', null, 'result-item');
  if (action) item.append(badge(action.label, action.tone));
  item.append(element('h3', title));
  if (description) item.append(element('p', description));
  for (const line of supporting.filter(Boolean)) item.append(element('p', line));
  addEvidence(item, 'Read source evidence', evidence.filter(Boolean));
  return item;
}
function renderOutput(run) {
  const result = run.result;
  const container = element('div');
  if (result.summary) container.append(element('p', result.summary, 'result-summary'));
  if (run.kind === 'rfi') {
    const board = run.owner ? (run.canShare ? state.dashboard?.sharedBoard : state.dashboard?.board) : null;
    const documents = new Map([...arr(board?.documents), ...arr(run.payload?.documents)].map(document => [document.id, document.title]));
    const groups = new Map(arr(result.groups).map(group => [group.id, group.title]));
    const earlier = new Map(arr(result.items).map(item => [item.id, item.title]));
    const tasks = new Map(arr(board?.tasks).map(task => [task.id, task.title]));
    for (const item of arr(result.items)) {
      const related = groups.get(item.groupId) || tasks.get(item.targetTaskId) || earlier.get(item.duplicateOfItemId);
      container.append(outputItem({
        title:item.title || 'Project request', action:{label:actions[item.action] || 'Review request',tone:actions[item.action] ? item.action : ''},
        description:item.requirement, supporting:[related ? 'Related work · ' + related : '', item.reason, item.answer, ...arr(item.warnings).map(warning => typeof warning === 'string' ? warning : warning.message || warning.quote)],
        evidence:[item.sourceQuote && [documents.get(item.sourceDocumentId), item.sourceQuote].filter(Boolean).join('\n'), ...arr(item.citations).map(citation => [documents.get(citation.documentId), citation.quote].filter(Boolean).join('\n'))]
      }));
    }
    for (const source of arr(run.payload?.documents)) addEvidence(container, source.title + ' · Revision ' + source.revision, [source.text]);
  } else if (run.kind === 'meeting') {
    for (const note of arr(result.items)) {
      const evidence = typeof note.evidence === 'string' ? [note.evidence] : arr(note.evidence || note.citations || note.source_quotes).map(source => typeof source === 'string' ? source : source.quote || source.text);
      const heading = {decision:'Decision',action:'Action item',schedule:'Schedule',question:'Open question'}[note.kind];
      container.append(outputItem({
        title:note.title || note.label || heading || 'Meeting note',
        description:note.text || note.detail || note.description || note.requirement,
        supporting:[note.owner ? 'Owner · ' + note.owner : '', (note.due || note.deadline) ? 'Due · ' + (note.due || note.deadline) : '', ...arr(note.flags)],
        evidence
      }));
    }
    if (run.payload?.transcript) addEvidence(container, 'Read original transcript', [run.payload.transcript]);
  } else {
    for (const finding of arr(result.findings)) container.append(outputItem({
      title:finding.title || 'Report finding', description:finding.observation,
      supporting:[finding.consequence, finding.action, finding.owner ? 'Owner · ' + finding.owner : '', finding.due ? 'Due · ' + finding.due : '', finding.uncertainty],
      evidence:arr(finding.evidence).map(source => [source.report_id, source.quote].filter(Boolean).join('\n'))
    }));
  }
  if (!arr(result.items).length && !arr(result.findings).length && !result.summary) {
    container.prepend(element('p', 'No findings to review.', 'result-summary'));
  }
  return container;
}
function draftEditor(data) {
  const {run} = data;
  const form = element('form', null, 'draft-editor');
  const originals = draftFields(run.kind,run.originalResult || run.result);
  const items = run.kind === 'daily' ? run.result.findings : run.result.items;
  const fields = originals.map(field => ({
    ...field, value: (field.index === -1 ? run.result : items[field.index])[field.key] ?? ''
  }));
  const cards = [...renderOutput(run).querySelectorAll('.result-item')];
  const inputs = [];
  const sections = new Map();
  form.append(element('h3','Edit draft'),element('p','Revise the wording, then save your changes before recording a review decision.', 'field-help'));
  for (const field of fields) {
    const {index,key,label,value,limit} = field;
    if (!sections.has(index)) {
      const section = element('details', null, 'draft-section');
      const title = cards[index]?.querySelector('h3')?.textContent || 'Draft item';
      section.append(element('summary', index === -1 ? 'Summary' : (index+1) + '. ' + title));
      section.open = index === 0 || (index === -1 && !cards.length);
      const source = cards[index]?.querySelector('.sources');
      if (source) section.append(source);
      sections.set(index,section);
      form.append(section);
    }
    const wrap = element('label',label);
    const input = element(field.choices ? 'select' : limit<=300 ? 'input' : 'textarea');
    if (field.choices) {
      for (const [key,label] of Object.entries(field.choices)) input.add(new Option(label,key));
    }
    input.value = value;
    if (input.tagName==='TEXTAREA') input.rows = 3;
    input.maxLength = Math.max(limit,value.length);
    wrap.append(input);
    sections.get(index).append(wrap);
    inputs.push(input);
  }
  const error = element('p', null, 'form-error');
  error.role = 'alert';
  error.hidden = true;
  const actions = element('div',null,'result-actions');
  const save = element('button','Save revisions','button button-primary');
  save.type = 'submit';
  actions.append(save,button('Cancel edits',()=>renderRun(data)));
  form.append(error,actions);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    formError(form);
    const edits = [];
    for (const [i, field] of fields.entries()) {
      const value = inputs[i].value.trim();
      if (value===originals[i].value) continue;
      if ((!value && field.required) || value.length>field.limit) {
        sections.get(field.index).open = true;
        inputs[i].focus();
        formError(form,'Check the wording in '+field.label+'.');
        return;
      }
      edits.push({index:field.index,key:field.key,value});
    }
    busy(form,true);
    const requestId = state.detailRequest;
    try {
      await api('/runs/'+encodeURIComponent(run.id)+'/draft',{version:run.draftVersion,edits});
      await refreshDashboard({quiet:true});
      if (requestId===state.detailRequest && $('result-dialog').open) await openRun(run.id);
      notice('Draft saved.');
    } catch (failure) {
      formError(form,failure.message);
    } finally { busy(form,false); }
  });
  return form;
}

function reviewForm(run) {
  const form = element('form', null, 'review-form');
  form.append(element('h3', 'Review this draft'));
  const decision = element('label', 'Decision');
  const select = element('select');
  select.name = 'decision';
  const allowed = run.reviewDecisions ?? ['accept','revise'];
  for (const [value, title] of [['accept','Accept draft'],['revise','Needs changes']]) {
    if (!allowed.includes(value)) continue;
    const option = element('option', title);
    option.value = value;
    select.append(option);
  }
  decision.append(select);
  const notes = element('label', 'Review note');
  const textarea = element('textarea');
  textarea.name = 'notes';
  textarea.rows = 3;
  textarea.maxLength = 2000;
  textarea.required = true;
  textarea.placeholder = 'What did you check? What should change?';
  notes.append(textarea);
  const submit = element('button', 'Save review', 'button button-primary wide');
  submit.type = 'submit';
  const error = element('p', null, 'form-error');
  error.role = 'alert';
  error.hidden = true;
  form.append(decision, notes, error, submit);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    formError(form);
    busy(form, true);
    const values = new FormData(form);
    try {
      await api(`/runs/${encodeURIComponent(run.id)}/review`, {decision:values.get('decision'),notes:String(values.get('notes')).trim(),version:run.draftVersion});
      await refreshDashboard({quiet:true});
      if ($('result-dialog').open) await openRun(run.id);
      notice('Review saved.');
    } catch (failure) {
      formError(form, failure.message);
    } finally {
      busy(form, false);
    }
  });
  return form;
}
function guidanceForm(run) {
  const section = element('details', null, 'review-receipt saved-guidance-form');
  const form = element('form');
  const heading = element('label', 'Instruction');
  const input = element('textarea');
  input.name = 'instruction';
  input.required = true;
  input.maxLength = 500;
  input.rows = 3;
  input.placeholder = 'For example, track the requested inspection date separately from written acceptance.';
  heading.append(input);
  const submit = element('button', 'Save guidance', 'button button-secondary');
  submit.type = 'submit';
  const status = element('p', null, 'field-help');
  status.setAttribute('role', 'status');
  const error = element('p', null, 'form-error');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  form.append(heading, submit, error, status);
  section.append(
    element('summary', 'Save guidance for future RFI reviews'),
    element('p', run.guidanceScope === 'shared' ? 'Write an instruction suitable for reviews using coordination history.' : 'Write an instruction for future standard reviews.', 'field-help'),
    form
  );
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const text = input.value.trim();
    formError(form);
    if (!text) {
      formError(form, 'Enter an instruction.');
      return;
    }
    busy(form, true);
    try {
      await api(`/runs/${encodeURIComponent(run.id)}/guidance`, {text});
      input.disabled = true;
      input.value = '';
      status.textContent = 'Guidance saved for future RFI reviews.';
      await refreshDashboard({quiet:true});
    } catch (failure) {
      formError(form, failure.message);
    } finally {
      busy(form, false);
      submit.disabled = input.disabled;
    }
  });
  return section;
}
function renderRun(data, editing = false) {
  const {run,review} = data;
  $('result-heading').textContent = run.title;
  $('result-kicker').textContent = kinds[run.kind]?.label.toUpperCase() || 'RUN RESULTS';
  const root = $('result-body');
  const detail = element('p', [shortDate(run.createdAt), run.guidanceScope==='shared' ? 'Coordination history' : ''].filter(Boolean).join(' · '), 'result-summary');
  root.replaceChildren(badge(draftStatus(run), run.changesRequested && !run.acceptedAt ? 'waiting' : run.status), detail);
  if (run.useGuidance) {
    const version = Number.isInteger(run.guidanceVersion) ? ` · Version ${run.guidanceVersion}` : '';
    root.append(element('p', 'Saved guidance selected' + version, 'field-help'));
    addEvidence(root, 'Read guidance selected for this run', arr(run.guidance).map(instruction => instruction.text).filter(Boolean));
  }
  if (run.result) {
    if (run.draftVersion) root.append(element('p','Revision '+run.draftVersion+' · '+run.editedBy,'field-help'));
    if (editing) {
      root.append(draftEditor(data));
    } else {
      if (run.canEdit) root.append(button('Edit draft',()=>renderRun(data,true),'button-primary'));
      root.append(renderOutput(run));
    }
    if (run.draftVersion || editing) {
      const original = element('details',null,'sources original-draft');
      original.append(element('summary','View original AI draft'),renderOutput({...run,result:run.originalResult || run.result}));
      root.append(original);
    }
  }
  else if (run.error) root.append(element('p', run.error, 'result-summary'));
  else root.append(element('p', run.stage || (run.status === 'queued' ? 'Waiting for processing.' : 'Processing the submitted records.'), 'result-summary'));
  appendSheetReferences(root, JSON.stringify(run.payload));
  const controls = element('div', null, 'result-actions');
  if (active(run.status)) controls.append(button('Check status', () => openRun(run.id)));
  if (controls.childElementCount) root.append(controls);
  if (review) {
    const receipt = element('section', null, 'review-receipt');
    receipt.append(element('h3', review.decision === 'accept' ? 'Latest review · Accepted' : 'Latest review · Changes requested'), element('p', review.notes, 'result-summary'));
    if (run.acceptedAt && currentPage!=='completed') {
      const link = element('a','Open completed work','text-link');
      link.href = '#completed';
      link.addEventListener('click',() => $('result-dialog').close());
      receipt.append(link);
    }
    if (review.applied) receipt.append(element('p', 'Saved to reviewed work.', 'field-help'));
    root.append(receipt);
  }
  if (!editing && run.canReview && run.status === 'completed') root.append(reviewForm(run));
  if (run.canPublishGuidance) root.append(guidanceForm(run));
}
async function openRun(id) {
  const requestId = ++state.detailRequest;
  const dialog = $('result-dialog');
  $('result-heading').textContent = 'Review details';
  $('result-kicker').textContent = 'RUN RESULTS';
  $('result-body').replaceChildren(element('p', 'Loading review…', 'result-summary'));
  if (!dialog.open) dialog.showModal();
  try {
    const data = await api(`/runs/${encodeURIComponent(id)}`);
    if (requestId === state.detailRequest && dialog.open) renderRun(data);
  } catch (error) {
    if (requestId === state.detailRequest && dialog.open) $('result-body').replaceChildren(element('p', error.message, 'form-error'));
  }
}
$('result-dialog').addEventListener('close', () => {
  ++state.detailRequest;
  $('result-body').replaceChildren();
});

const inviteForm = $('invite-form');
for (const [key,label] of Object.entries(trades)) inviteForm.elements.subrole.add(new Option(label,key));
const inviteRoleHelp = {
  gc_manager:'Can see all project items, manage access, invite teammates, and review drafts.',
  gc_supervisor:'Can respond to assigned drafts with changes. Managers accept drafts.',
  gc_employee:'Can submit and share their own work and read assigned project items.',
  sub_lead:'Can share their work with GC reviewers, accept or respond to their own RFI drafts, and add documents.',
  sub_field:'Can submit and share their own work and read assigned project items.',
  architect_lead:'Can upload drawings and add documents, and read assigned project items.',
  architect_designer:'Can upload drawings and add documents, and read assigned project items.'
};
function syncInviteRole() {
  const role = inviteForm.elements.subrole.value;
  $('invite-role-help').textContent = inviteRoleHelp[role] || 'Can submit work and read items assigned to this person or trade.';
  $('invite-trade-field').hidden = !role.startsWith('sub_');
  inviteForm.elements.trade.disabled = $('invite-trade-field').hidden;
}
inviteForm.elements.subrole.addEventListener('change', syncInviteRole);
$('invite-button').addEventListener('click', () => {
  inviteForm.reset();
  syncInviteRole();
  inviteForm.hidden = false;
  formError(inviteForm);
  $('invite-result').hidden = true;
  $('invite-value').value = '';
  $('copy-status').textContent = '';
  $('invite-dialog').showModal();
});
inviteForm.addEventListener('submit', async event => {
  event.preventDefault();
  formError(inviteForm);
  busy(inviteForm, true);
  const values = new FormData(inviteForm);
  try {
    const invite = await api('/invites', {email:String(values.get('email')).trim(),trade:String(values.get('trade') || '').trim(),subrole:values.get('subrole')});
    if (!$('invite-dialog').open) return;
    $('invite-value').value = invite.code;
    const joinURL = new URL('#join', location.href).href;
    const projectName = state.dashboard.project.name;
    $('invite-recipient').textContent = 'Invitation for '+values.get('email');
    $('invite-message').value = 'Join '+projectName+' as '+invite.roleLabel+'. Open '+joinURL+
      ' and create your account using '+values.get('email')+'.\n\nInvitation code: '+invite.code+
      '\nExpires '+shortDate(invite.expiresAt)+'.';
    $('invite-expiry').textContent = [invite.roleLabel, invite.expiresAt && 'Expires ' + shortDate(invite.expiresAt)].filter(Boolean).join(' · ');
    $('invite-result').hidden = false;
    inviteForm.hidden = true;
  } catch (error) {
    formError(inviteForm, error.message);
  } finally {
    busy(inviteForm, false);
  }
});
$('invite-dialog').addEventListener('close', () => {
  $('invite-value').value = '';
  $('invite-message').value = '';
});
for (const [id,field,label] of [['copy-invitation','invite-message','Invitation'],['copy-invite','invite-value','Code']]) {
  $(id).addEventListener('click', async () => {
    const source = $(field);
    try {
      await navigator.clipboard.writeText(source.value);
      $('copy-status').textContent = label+' copied.';
    } catch {
      source.focus();
      source.select();
      $('copy-status').textContent = label+' selected. Copy it to share.';
    }
  });
}

for (const close of document.querySelectorAll('[data-close]')) close.addEventListener('click', () => $(close.dataset.close).close());
window.addEventListener('hashchange',() => {
  $('account-menu').open=false;
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  paintRoute();
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.dashboard && currentView() === 'workspace') refreshDashboard({quiet:true});
  else scheduleRefresh();
});
syncSignup();
paintRoute();
if (!staticLanding) refreshDashboard();
