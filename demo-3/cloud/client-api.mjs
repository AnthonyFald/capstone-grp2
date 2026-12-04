import {memberFields,memberTables,settings,manageProject,saveProfile,withMemberships} from './account-projects.mjs';
import {accessRole,accessRoles,trades} from '../public/client/project-roles.mjs';
import {withAccessSchema,readable,readParams,accessDirectory,saveAccess,changeRole} from './member-access.mjs';
import {withQueueSchema,queueSlot,setQueuePaused,swapQueueSlots,reorderQueueSlots} from './queue-controls.mjs';
import {applyConsolidation, combinedDocuments, emptyBoard, validateBoardCapacity} from './consolidation.mjs';
import {publicBoard, readFrozenBoard} from './board-api.mjs';
import {saveDrawing, openDrawing} from './drawings.mjs';
import {draftFields, applyDraftEdits} from '../public/client/draft-fields.mjs';

export const CLIENT_PREFIX = '/client';
export class ClientError extends Error {
  constructor(status, code, message) {
    super(message);
    Object.assign(this, {status, code});
  }
}

const fail = (status, code, message) => { throw new ClientError(status, code, message); };
const encoder = new TextEncoder();
const id = label => label + '_' + crypto.randomUUID();
const hex = buffer => Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, '0')).join('');
const random = length => hex(crypto.getRandomValues(new Uint8Array(length)));
const now = () => new Date().toISOString();
const future = ms => new Date(Date.now() + ms).toISOString();
const json = JSON.stringify;
const parse = (value, fallback = null) => value == null ? fallback : JSON.parse(value);
const sessionAge = 12 * 60 * 60;
const cookieName = 'evergreen_client';

const memberRoles = Object.freeze({
  gc_manager: {family:'gc', label:'GC manager', gcShared:'all', invite:true, submit:true, respond:true, accept:true, addDocument:true, plan:true, restricted:true, addRestricted:true},
  gc_supervisor: {family:'gc', label:'GC supervisor', gcShared:'rfi', submit:true, respond:true, addDocument:true, plan:true, share:true},
  gc_employee: {family:'gc', label:'GC general employee', submit:true, share:true},
  sub_lead: {family:'sub', label:'Subcontractor lead', submit:true, respond:true, accept:true, addDocument:true, share:true},
  sub_field: {family:'sub', label:'Subcontractor field employee', submit:true, share:true},
  architect_lead: {family:'architect', label:'Project architect', addDocument:true, restricted:true},
  architect_designer: {family:'architect', label:'Architectural team member', addDocument:true}
});
const founderRole = role => role === 'gc' ? 'gc_manager' : 'sub_lead';
const memberRole = user => memberRoles[user.role_key ?? founderRole(user.role)];
const capabilitiesFor = user => {
  const role = memberRole(user);
  return {
    invite:!!role.invite, submit:!!role.submit, review:!!(role.respond || role.accept),
    respond:!!role.respond, accept:!!role.accept, sharedReviews:role.gcShared || 'none',
    share:!!(role.share && user.joined_project), addDocument:!!role.addDocument,
    plan:!!role.plan, restricted:!!role.restricted, addRestricted:!!role.addRestricted
  };
};
const joinedProject = "EXISTS(SELECT 1 FROM client_users g WHERE g.project_id=u.project_id AND g.role='gc' AND NOT EXISTS(SELECT 1 FROM client_memberships x WHERE x.member_id=g.id AND x.active=0)) AS joined_project";

function string(value, label, min, max) {
  if (typeof value !== 'string' || value.trim().length < min || value.length > max || /\u0000/.test(value)) {
    fail(400, 'invalid_input', label + ' must contain ' + min + '–' + max + ' characters.');
  }
  return value.trim();
}

function email(value) {
  const address = string(value, 'Email address', 5, 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) fail(400, 'invalid_email', 'Enter a valid email address.');
  return address;
}

function passwordProof(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) fail(400, 'invalid_password', 'Refresh the page and use the sign-in form.');
  return value;
}

async function digest(value) {
  return hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
}

async function passwordHash(value, salt, env) {
  // Domain separation keeps client-password material distinct from owner-key use.
  // Deployments can set a dedicated stable pepper before creating any accounts.
  const pepper = env.CAPSTONE_CLIENT_AUTH_PEPPER || env.CAPSTONE_OWNER_TOKEN;
  if (typeof pepper !== 'string' || pepper.length < 32) fail(503, 'setup_required', 'Client sign-in is not available yet.');
  const mac = await crypto.subtle.importKey('raw', encoder.encode(pepper), {name:'HMAC', hash:'SHA-256'}, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', mac, encoder.encode('evergreen-client-password-proof-v1\u0000' + salt + '\u0000' + value)));
}

function equal(left, right) {
  let difference = left.length ^ right.length;
  for (let i = 0; i < left.length; i++) difference |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return difference === 0;
}

function setSessionCookie(request, response, token, age) {
  const headers = new Headers(response.headers);
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  headers.set('Set-Cookie', cookieName + '=' + token + '; Path=/api/capstone/v1/client; Max-Age=' + age + '; HttpOnly; SameSite=Strict' + secure);
  return new Response(response.body, {status:response.status, headers});
}

function sessionToken(request) {
  const cookie = (request.headers.get('cookie') || '').split(';').map(part => part.trim()).find(part => part.startsWith(cookieName + '='));
  const token = cookie?.slice(cookieName.length + 1);
  return /^[a-f0-9]{64}$/.test(token || '') ? token : null;
}

async function userFor(request, db) {
  const token = sessionToken(request);
  if (!token) fail(401, 'unauthorized', 'Sign in to open your project.');
  const user = await db.prepare(`SELECT ${memberFields},${joinedProject},
    (SELECT 1 FROM client_item_access LIMIT 1) AS access_schema FROM ${memberTables}
    JOIN client_sessions s ON s.user_id=u.id WHERE s.token_hash=? AND s.expires_at>?`).bind(await digest(token),now()).first();
  if (!user) fail(401, 'unauthorized', 'Your session ended. Sign in again.');
  if (user.active) return user;
  return await preferredMember(db,user.account_id) || user;
}

async function preferredMember(db,accountId) {
  return db.prepare(`SELECT ${memberFields},${joinedProject} FROM ${memberTables}
    WHERE a.id=? AND COALESCE(m.active,1)=1 ORDER BY m.visited DESC,p.name,u.id LIMIT 1`).bind(accountId).first();
}

function accountView(user) {
  if (user.active===0) return {user:{id:user.account_id,name:user.name,email:user.email},project:null,capabilities:{}};
  const role = memberRole(user);
  return {
    user:{id:user.id,name:user.name,email:user.email,role:role.family,subrole:user.role_key ?? founderRole(user.role),roleLabel:accessRoles[accessRole(user.role_key ?? founderRole(user.role),user.trade)],trade:user.trade},
    project:{id:user.project_id,name:user.project_name},
    capabilities:capabilitiesFor(user)
  };
}

async function newSession(request, env, user, reply, status) {
  const token = random(32),tokenHash=await digest(token);
  const db = env.CAPSTONE_DB;
  const at = now();
  await withMemberships(db,()=>db.batch([
    db.prepare('DELETE FROM client_sessions WHERE expires_at<=?').bind(at),
    db.prepare(`DELETE FROM client_sessions WHERE token_hash IN (
      SELECT s.token_hash FROM client_sessions s LEFT JOIN client_memberships m ON m.member_id=s.user_id
      WHERE COALESCE(m.account_id,s.user_id)=? ORDER BY s.created_at DESC,s.token_hash LIMIT -1 OFFSET 7)`).bind(user.account_id ?? user.id),
    db.prepare('INSERT INTO client_sessions(token_hash,user_id,created_at,expires_at) VALUES(?,?,?,?)').bind(tokenHash,user.id,at,future(sessionAge*1000))
  ]));
  return setSessionCookie(request, reply(accountView(user),status), token, sessionAge);
}

async function throttle(request, db, operation, address) {
  const bucket = Math.floor(Date.now() / 900000);
  const connection = request.headers.get('CF-Connecting-IP') || 'local';
  const limits = operation === 'signup' ? [24, 6, 4] : [300, 100, 100];
  // Start fresh sign-in counters when deploying the higher limit.
  const scope = operation === 'login' ? 'login:v2' : operation;
  const scopes = [scope + ':all', scope + ':ip:' + await digest(connection), scope + ':email:' + await digest(address)];
  for (let index = 0; index < scopes.length; index++) {
    const allowed = await db.prepare('INSERT INTO client_auth_rates(scope,bucket,hits) VALUES(?,?,1) ON CONFLICT(scope,bucket) DO UPDATE SET hits=hits+1 WHERE hits<? RETURNING hits').bind(scopes[index],bucket,limits[index]).first();
    if (!allowed) fail(429, 'try_later', 'Too many attempts. Try again in a few minutes.');
  }
  await db.prepare('DELETE FROM client_auth_rates WHERE bucket<?').bind(bucket-1).run();
}

async function signUp(request, env, tools) {
  if (env.CAPSTONE_CLIENT_SIGNUPS === 'closed') fail(403, 'signup_closed', 'New project signups are closed.');
  const db = env.CAPSTONE_DB, body = await tools.body(request);
  const address = email(body.email), name = string(body.name, 'Name', 2, 100), credential = passwordProof(body.passwordProof);
  let role = body.role;
  await throttle(request, db, 'signup', address);
  const at = now(), userId = id('client'), salt = random(16);
  let projectId, projectName, trade = '', invitation = null, codeHash = null;
  let roleKey;
  if (typeof body.inviteCode === 'string' && body.inviteCode.trim()) {
    const code = body.inviteCode.trim();
    if (!/^invite_[a-f0-9]{48}$/.test(code)) fail(400, 'invalid_invite', 'Use the invitation from your project manager.');
    codeHash = await digest(code);
    invitation = await db.prepare('SELECT i.*,r.role_key,p.name AS project_name FROM client_invites i JOIN client_projects p ON p.id=i.project_id LEFT JOIN client_invite_roles r ON r.code_hash=i.code_hash WHERE i.code_hash=? AND i.email=? AND i.used_by IS NULL AND i.expires_at>?').bind(codeHash,address,at).first();
    if (!invitation) fail(400, 'invalid_invite', 'This invitation is unavailable for this email address.');
    roleKey = invitation.role_key ?? 'sub_lead';
    if (role!==undefined && memberRoles[roleKey].family!==role) fail(400, 'invalid_invite', 'Choose the role named in your project invitation.');
    role = memberRoles[roleKey].family;
    ({project_id:projectId, project_name:projectName, trade} = invitation);
  } else {
    const specialty = typeof role==='string' && Object.hasOwn(trades,role) ? role : null;
    if (specialty) { role = 'sub'; trade = trades[specialty]; }
    if (!['gc','sub','architect'].includes(role)) fail(400, 'invalid_role', 'Choose your project role.');
    roleKey = specialty ? 'sub_field' : founderRole(role);
    if (role==='architect') fail(400, 'invite_required', 'Architects need an invitation from a project manager.');
    projectId = id('project');
    projectName = string(body.projectName, 'Project name', 2, 120);
    if (!specialty && role === 'sub' && body.trade) trade = string(body.trade,'Trade or scope',1,100);
  }
  const hash = await passwordHash(credential, salt, env);
  const statements = [];
  if (invitation) {
    statements.push(db.prepare('UPDATE client_invites SET used_by=? WHERE code_hash=? AND email=? AND used_by IS NULL AND expires_at>? AND (SELECT COUNT(*) FROM client_users WHERE instr(email,char(64))>0)<200').bind(userId,codeHash,address,at));
    statements.push(db.prepare('INSERT INTO client_users(id,project_id,name,email,role,trade,password_salt,password_hash,created_at) SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM client_invites WHERE code_hash=? AND used_by=?)').bind(userId,projectId,name,address,role==='gc'?'gc':'sub',trade,salt,hash,at,codeHash,userId));
    statements.push(db.prepare('INSERT INTO client_member_roles(user_id,role_key) SELECT ?,? WHERE EXISTS(SELECT 1 FROM client_users WHERE id=?)').bind(userId,roleKey,userId));
  } else {
    statements.push(db.prepare('INSERT INTO client_projects(id,name,created_at) SELECT ?,?,? WHERE (SELECT COUNT(*) FROM client_users WHERE instr(email,char(64))>0)<200').bind(projectId,projectName,at));
    statements.push(db.prepare('INSERT INTO client_users(id,project_id,name,email,role,trade,password_salt,password_hash,created_at) SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM client_projects WHERE id=?)').bind(userId,projectId,name,address,role,trade,salt,hash,at,projectId));
    if (roleKey!==founderRole(role)) statements.push(db.prepare('INSERT INTO client_member_roles(user_id,role_key) SELECT ?,? WHERE EXISTS(SELECT 1 FROM client_users WHERE id=?)').bind(userId,roleKey,userId));
  }
  let results;
  try { results = await db.batch(statements); }
  catch (error) {
    if (/UNIQUE constraint.*client_users\.email/i.test(error.message)) fail(409, 'account_exists', 'An account already uses this email. Sign in.');
    throw error;
  }
  if (!results[1]?.meta?.changes) {
    if (invitation) fail(409, 'invite_unavailable', 'The invitation has already been used or the free signup limit was reached.');
    fail(429, 'signup_capacity', 'The free demo has reached its signup limit.');
  }
  return newSession(request,env,{id:userId,project_id:projectId,project_name:projectName,name,email:address,role,role_key:roleKey,trade,joined_project:!!invitation},tools.reply,201);
}

async function signIn(request, env, tools) {
  const db = env.CAPSTONE_DB, body = await tools.body(request);
  const address = email(body.email), credential = passwordProof(body.passwordProof);
  await throttle(request,db,'login',address);
  const user = await withMemberships(db,()=>db.prepare(`SELECT u.*,m.role_key,p.name AS project_name,${joinedProject} FROM client_users u JOIN client_projects p ON p.id=u.project_id LEFT JOIN client_member_roles m ON m.user_id=u.id WHERE u.email=?`).bind(address).first());
  const actual = await passwordHash(credential, user?.password_salt || '0'.repeat(32), env);
  if (!equal(actual,user?.password_hash || '0'.repeat(64)) || !user) fail(401,'invalid_credentials','The email or password is incorrect.');
  const preferred=await preferredMember(db,user.id);
  return newSession(request,env,preferred || {...user,account_id:user.id,active:0},tools.reply,200);
}

async function invite(request, db, user, tools) {
  if (!capabilitiesFor(user).invite) fail(403,'forbidden','Only GC managers can invite teammates.');
  const body = await tools.body(request);
  const requested = body.subrole ?? 'sub_lead';
  const specialty = typeof requested==='string' && Object.hasOwn(trades,requested);
  const roleKey = specialty ? 'sub_field' : requested;
  if (typeof roleKey!=='string' || !Object.hasOwn(memberRoles,roleKey)) fail(400,'invalid_role','Choose a teammate role.');
  const address = email(body.email), trade = specialty ? trades[requested] : memberRoles[roleKey].family==='sub'&&body.trade ? string(body.trade,'Trade or scope',1,100) : '';
  const at = now(), expiresAt = future(48*3600000), code = 'invite_' + random(24);
  const codeHash = await digest(code);
  const [created] = await db.batch([
    db.prepare('INSERT INTO client_invites(code_hash,project_id,email,trade,created_at,expires_at) SELECT ?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM client_invites WHERE project_id=? AND expires_at>? AND used_by IS NULL)<15').bind(codeHash,user.project_id,address,trade,at,expiresAt,user.project_id,at),
    db.prepare('INSERT INTO client_invite_roles(code_hash,role_key) SELECT ?,? WHERE EXISTS(SELECT 1 FROM client_invites WHERE code_hash=?)').bind(codeHash,roleKey,codeHash)
  ]);
  if (!created.meta?.changes) fail(429,'invite_capacity','This project has reached its open-invitation limit.');
  return tools.reply({code,expiresAt,roleLabel:accessRoles[accessRole(roleKey,trade)]},201);
}

const access = readable('cr.project_id','cr.user_id','cr.job_id');
const accessParams = readParams;
const latestEvaluation = 'LEFT JOIN client_evaluations e ON e.id=(SELECT id FROM client_evaluations WHERE job_id=j.id ORDER BY created_at DESC,id DESC LIMIT 1)';

function runView(row, user) {
  const owner = row.user_id===user.id;
  const {accept,respond,share} = capabilitiesFor(user);
  const reviewDecisions = row.status==='completed'&&!row.own_review ? [...(accept?['accept']:[]),...(respond?['revise']:[])] : [];
  return {
    id:row.id,title:row.title,kind:row.kind,status:row.status,stage:row.stage,
    createdAt:row.created_at,completedAt:row.completed_at,
    shared:!!row.shared,owner,submittedBy:row.submitted_by,
    reviewed:!!row.review_id && (!row.draft_at || row.review_at>=row.draft_at),timings:parse(row.timings_json),
    acceptedAt:row.accepted_at || null, changesRequested:row.review_decision==='revise' && (!row.draft_at || row.review_at>=row.draft_at),
    draftVersion:row.draft_version || 0,
    canReview:reviewDecisions.length>0,reviewDecisions,
    canShare:owner&&!!row.shareable&&share,
    canPublishGuidance:owner&&accept&&row.kind==='rfi'&&row.status==='completed'&&!!row.own_review&&!row.saved_guidance,
    guidanceScope:row.shareable?'shared':'private',
    useGuidance:!!row.lesson_release_id,
    guidanceVersion:row.lesson_version||null,
    guidanceSnapshotId:row.lesson_release_id||null,
    error:row.status==='failed'?'The processing host could not complete this run.':null
  };
}

function reviewView(row) {
  return row?.review_id ? {decision:row.review_decision,notes:row.review_notes,metrics:parse(row.metrics_json,{}),createdAt:row.review_at,applied:!!row.review_applied} : null;
}

const runFields = `j.id,j.title,j.kind,j.status,j.stage,j.created_at,j.completed_at,j.timings_json,j.lesson_release_id,j.lesson_version,cr.user_id,cr.project_id,cr.shared,cr.shareable,u.name AS submitted_by,e.id AS review_id,e.metrics_json,e.decision AS review_decision,e.notes AS review_notes,e.created_at AS review_at,e.applied AS review_applied,EXISTS(SELECT 1 FROM client_guidance g WHERE g.source_job_id=j.id) AS saved_guidance,(SELECT MAX(a.created_at) FROM client_evaluations a WHERE a.job_id=j.id AND a.decision='accept') AS accepted_at`;
const ownReview = "COALESCE(d.version,0) AS draft_version,d.updated_at AS draft_at,EXISTS(SELECT 1 FROM client_evaluations WHERE job_id=j.id AND reviewer_id=? AND (decision='accept' OR d.updated_at IS NULL OR created_at>=d.updated_at)) AS own_review";
const runTables = 'FROM client_runs cr JOIN jobs j ON j.id=cr.job_id JOIN client_users u ON u.id=cr.user_id LEFT JOIN client_draft_edits d ON d.job_id=j.id ' + latestEvaluation;

// Existing Field Office databases predate draft revisions. Retry only the two
// read-only queries that can be the first access after a deployment.
async function readWithDrafts(db, read) {
  try {
    return await read();
  } catch (error) {
    if (!/no such table: (?:main\.)?client_draft_edits\b/i.test(String(error))) throw error;
    await db.prepare(`CREATE TABLE IF NOT EXISTS client_draft_edits (
  job_id TEXT PRIMARY KEY REFERENCES client_runs(job_id),
  version INTEGER NOT NULL,
  edits_json TEXT NOT NULL,
  editor_id TEXT NOT NULL REFERENCES client_users(id),
  updated_at TEXT NOT NULL
)`).run();
    return read();
  }
}

async function getRun(db, user, runId) {
  const row = await readWithDrafts(db, () => db.prepare('SELECT '+runFields+','+ownReview+",d.edits_json,(SELECT name FROM client_users WHERE id=d.editor_id) AS editor_name,j.payload_json,j.result_json,j.provenance_json,j.lesson_snapshot_json "+runTables+' WHERE j.id=? AND '+access).bind(user.id,runId,...accessParams(user)).first());
  if (!row) fail(404,'not_found','This run is unavailable.');
  return row;
}

async function readClientBoard(db, userId, shareable) {
  const row = await db.prepare('SELECT state_json FROM client_boards WHERE user_id=? AND shareable=?').bind(userId,shareable).first();
  return row ? parse(row.state_json) : emptyBoard();
}

function guidanceView(row) {
  return {id:row.id,text:row.text,version:row.version,createdAt:row.created_at,sourceRunId:row.source_job_id,scope:row.shareable?'shared':'private'};
}

async function guidanceSnapshot(db, user, shareable) {
  const active = await db.prepare('SELECT id,version,text,created_at FROM client_guidance WHERE user_id=? AND shareable=? AND archived_at IS NULL ORDER BY version').bind(user.id,shareable).all();
  const lessons = (active.results||[]).map(row=>({id:row.id,version:row.version,text:row.text,approved:true,approvedBy:user.id,approvedAt:row.created_at,appliesTo:['rfi']}));
  if (!lessons.length) fail(409,'guidance_unavailable','Save reusable guidance in this scope before turning it on.');
  const snapshot = json(lessons);
  return {snapshot,version:lessons.at(-1).version,id:'guidance_'+await digest(snapshot)};
}

async function publishGuidance(request, db, user, runId, tools) {
  if (!capabilitiesFor(user).accept) fail(403,'forbidden','Your role cannot save review guidance.');
  const run = await getRun(db,user,runId);
  if (run.user_id!==user.id) fail(403,'forbidden','Only the person who submitted this run can save its guidance.');
  if (run.kind!=='rfi' || run.status!=='completed' || !run.own_review) fail(409,'review_required','Review your completed RFI result before saving guidance.');
  if (run.saved_guidance) fail(409,'guidance_exists','This reviewed run already has a saved instruction.');
  const body = await tools.body(request);
  const text = string(body.text,'Reusable guidance',1,500);
  const review = await db.prepare('SELECT id FROM client_evaluations WHERE job_id=? AND reviewer_id=?').bind(runId,user.id).first();
  const created = await db.prepare(`INSERT INTO client_guidance(id,user_id,shareable,version,text,source_job_id,source_review_id,created_at)
    SELECT ?,?,?,COALESCE((SELECT MAX(version) FROM client_guidance WHERE user_id=? AND shareable=?),0)+1,?,?,?,?
    WHERE (SELECT COUNT(*) FROM client_guidance WHERE user_id=? AND shareable=? AND archived_at IS NULL)<8
    ON CONFLICT(source_job_id) DO NOTHING RETURNING *`)
    .bind(id('guidance'),user.id,run.shareable,user.id,run.shareable,text,runId,review.id,now(),user.id,run.shareable).first();
  if (!created) {
    const duplicate = await db.prepare('SELECT id FROM client_guidance WHERE source_job_id=?').bind(runId).first();
    if (duplicate) fail(409,'guidance_exists','This reviewed run already has a saved instruction.');
    fail(409,'guidance_capacity','This scope already has eight active instructions. Archive one before saving another.');
  }
  return tools.reply({guidance:guidanceView(created)},201);
}

async function archiveGuidance(db, user, guidanceId, reply) {
  if (!capabilitiesFor(user).accept) fail(403,'forbidden','Your role cannot archive review guidance.');
  const archived = await db.prepare('UPDATE client_guidance SET archived_at=COALESCE(archived_at,?) WHERE id=? AND user_id=? RETURNING id').bind(now(),guidanceId,user.id).first();
  if (!archived) fail(404,'not_found','This instruction is unavailable.');
  return reply({archived:true});
}

function metricsView(rows) {
  const evaluation = {reviewedRuns:0, assessedRuns:0, generationSeconds:0, reviewSeconds:0, manualSeconds:0, matchedRuns:0, assistedSeconds:0, matchedManualSeconds:0, correctFacts:0, incorrectFacts:0, missingFacts:0, extraErrors:0, accuracy:null, completeness:null};
  for (const row of rows) {
    const generation = parse(row.timings_json)?.totalMs;
    if (Number.isFinite(generation)) evaluation.generationSeconds += generation / 1000;
    const metrics = reviewView(row)?.metrics;
    if (!metrics) continue;
    evaluation.reviewedRuns++;
    if (Number.isFinite(metrics.reviewSeconds)) evaluation.reviewSeconds += metrics.reviewSeconds;
    if (Number.isFinite(metrics.manualSeconds)) evaluation.manualSeconds += metrics.manualSeconds;
    if (Number.isFinite(generation) && Number.isFinite(metrics.reviewSeconds) && metrics.manualSeconds>0) {
      evaluation.matchedRuns++;
      evaluation.assistedSeconds += generation/1000 + metrics.reviewSeconds;
      evaluation.matchedManualSeconds += metrics.manualSeconds;
    }
    const keys = ['correctFacts','incorrectFacts','missingFacts','extraErrors'];
    if (keys.every(key => Number.isInteger(metrics[key]))) {
      evaluation.assessedRuns++;
      for (const key of keys) evaluation[key] += metrics[key];
    }
  }
  const claims = evaluation.correctFacts + evaluation.incorrectFacts + evaluation.extraErrors;
  const required = evaluation.correctFacts + evaluation.incorrectFacts + evaluation.missingFacts;
  if (claims) evaluation.accuracy = 100*evaluation.correctFacts/claims;
  if (required) evaluation.completeness = 100*evaluation.correctFacts/required;
  return evaluation;
}

const recordFields = 'r.id,r.kind,r.visibility,r.classification,r.title,r.scheduled_for,r.created_at,u.name AS author';
const recordTables = 'FROM client_project_records r JOIN client_users u ON u.id=r.author_id WHERE '+readable('r.project_id','r.author_id','r.id');

function recordView(row) {
  return {id:row.id,kind:row.kind,visibility:row.visibility,dataClassification:row.classification,title:row.title,scheduledFor:row.scheduled_for,createdAt:row.created_at,author:row.author};
}

async function listProjectRecords(db, user) {
  const rows = await db.prepare(`SELECT ${recordFields} ${recordTables} ORDER BY r.created_at DESC,r.id DESC`).bind(...readParams(user)).all();
  return (rows.results||[]).map(recordView);
}

async function readProjectRecord(db, user, recordId, reply) {
  const row = await db.prepare(`SELECT ${recordFields},r.details ${recordTables} AND r.id=?`).bind(...readParams(user),recordId).first();
  if (!row) fail(404,'not_found','This project record is unavailable.');
  return reply({record:{...recordView(row),details:row.details}});
}

async function addProjectRecord(request, db, user, tools) {
  const {kind, visibility, dataClassification, title, details, scheduledFor, clientRequestId} = await tools.body(request);
  if (!['document','task','milestone'].includes(kind)) fail(400,'invalid_record','Choose document, task, or milestone.');
  const permissions = capabilitiesFor(user);
  if (!(kind==='document' ? permissions.addDocument : permissions.plan)) fail(403,'forbidden','Your role cannot add this type of project record.');
  if (!['project','restricted'].includes(visibility)) fail(400,'invalid_visibility','Choose who can see this project record.');
  if (visibility==='restricted' && !permissions.addRestricted) fail(403,'forbidden','Only GC managers can publish restricted records.');
  if (!['synthetic','authorized'].includes(dataClassification)) fail(400,'invalid_classification','Choose test records or authorized project records.');
  const name = string(title,'Record name',2,160);
  const content = string(details,'Record details',1,kind==='document'?30000:2000);
  let date = null;
  if (scheduledFor || kind==='milestone') {
    if (kind==='document' || typeof scheduledFor!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(scheduledFor)) fail(400,'invalid_date','Choose a date for this task or milestone.');
    const timestamp = new Date(scheduledFor+'T00:00:00Z');
    if (!Number.isFinite(timestamp.getTime()) || timestamp.toISOString().slice(0,10)!==scheduledFor) fail(400,'invalid_date','Choose a valid date.');
    date = scheduledFor;
  }
  const requestId = string(clientRequestId,'Request ID',1,100);
  const recordId = 'record_' + await digest(json([user.id,requestId])), at = now();
  const created = await db.prepare(`INSERT OR IGNORE INTO client_project_records(id,project_id,author_id,kind,visibility,classification,title,details,scheduled_for,created_at)
    SELECT ?,?,?,?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM client_project_records WHERE project_id=?)<80
    AND (SELECT COUNT(*) FROM client_project_records)<600`).bind(recordId,user.project_id,user.id,kind,visibility,dataClassification,name,content,date,at,user.project_id).run();
  if (!created.meta?.changes) {
    const existing = await db.prepare(`SELECT ${recordFields},r.details ${recordTables} AND r.id=? AND r.author_id=?`).bind(...readParams(user),recordId,user.id).first();
    if (!existing) fail(429,'record_capacity','The free demo has reached its project-record limit.');
    if (existing.kind!==kind || existing.visibility!==visibility || existing.classification!==dataClassification || existing.title!==name || existing.details!==content || existing.scheduled_for!==date) fail(409,'idempotency_conflict','This request ID belongs to a different record.');
    return tools.reply({record:recordView(existing)});
  }
  return tools.reply({record:{id:recordId,kind,visibility,dataClassification,title:name,scheduledFor:date,createdAt:at,author:user.name}},201);
}

async function queueAction(request, db, user, tools) {
  const body = await tools.body(request);
  const manager = capabilitiesFor(user).invite;
  if (body.action==='pause' || body.action==='resume') {
    if (!manager) fail(403,'forbidden','Only the GC manager can pause or resume this project.');
    await setQueuePaused(db,user.project_id,body.action==='pause');
    return tools.reply({ok:true});
  }
  if (body.action==='reorder') {
    const items = body.items;
    if (!Array.isArray(items) || items.length<2 || items.length>20 ||
        items.some(item => typeof item?.id!=='string' || !item.id || item.id.length>128 ||
          typeof item.slot!=='string' || !item.slot || item.slot.length>256) ||
        new Set(items.map(item => item.id)).size!==items.length || new Set(items.map(item => item.slot)).size!==items.length)
      fail(400,'invalid_order','Choose distinct waiting submissions to reorder.');
    const updated = await withQueueSchema(db, () => reorderQueueSlots(db,items,user,manager));
    if (!updated) fail(409,'queue_changed','The queue changed. Check the updated order and try again.');
    return tools.reply({ok:true});
  }
  const manageable = async id => {
    if (typeof id!=='string') fail(400,'invalid_run','Choose a queued submission.');
    const row = await getRun(db,user,id);
    if (row.user_id!==user.id && !manager) fail(403,'forbidden','You cannot manage this submission.');
    return row;
  };
  const first = await manageable(body.id);
  if (body.action==='remove') {
    if (first.status==='canceled') return tools.reply({ok:true});
    const at = now();
    const [canceled] = await db.batch([
      db.prepare("UPDATE jobs SET status='canceled',stage='Removed from queue',completed_at=?,lease_expires_at=NULL WHERE id=? AND status IN ('queued','running')").bind(at,first.id),
      db.prepare("UPDATE job_attempts SET status='canceled',ended_at=? WHERE job_id=? AND status='running' AND EXISTS(SELECT 1 FROM jobs WHERE id=? AND status='canceled')").bind(at,first.id,first.id)
    ]);
    if (!canceled.meta?.changes) fail(409,'queue_changed','This submission already left the queue. Refresh to see its result.');
  } else if (body.action==='move') {
    const second = await manageable(body.otherId);
    if (first.id===second.id || typeof body.slot!=='string' || typeof body.otherSlot!=='string') fail(400,'invalid_order','Choose two different waiting submissions.');
    const swapped = await withQueueSchema(db, () => swapQueueSlots(db,{id:first.id,slot:body.slot},{id:second.id,slot:body.otherSlot}));
    if (!swapped) fail(409,'queue_changed','The queue changed. Check the updated order.');
  } else fail(400,'invalid_action','Unknown queue action.');
  return tools.reply({ok:true});
}

async function dashboard(db, user, reply) {
  const result = await withQueueSchema(db, () => readWithDrafts(db, () => db.prepare('SELECT '+runFields+','+ownReview+','+queueSlot('j')+' AS queue_slot '+runTables+' WHERE '+access+' ORDER BY j.created_at DESC,j.id DESC').bind(user.id,...accessParams(user)).all()));
  const rows = result.results || [];
  const paused = await withQueueSchema(db, () => db.prepare('SELECT project_id FROM client_queue_pauses WHERE project_id=?').bind(user.project_id).first());
  const last = await db.prepare("SELECT MAX(last_seen_at) AS last_seen_at FROM principals WHERE role='runner' AND revoked_at IS NULL").first();
  const lastSeenAt = last?.last_seen_at || null;
  const board = publicBoard(await readClientBoard(db,user.id,0));
  const sharedBoard = capabilitiesFor(user).share ? publicBoard(await readClientBoard(db,user.id,1)) : null;
  const active = await db.prepare('SELECT * FROM client_guidance WHERE user_id=? AND archived_at IS NULL ORDER BY version').bind(user.id).all();
  const guidance = {private:[],shared:[]};
  for (const row of active.results||[]) guidance[row.shareable?'shared':'private'].push(guidanceView(row));
  const projectRecords = await listProjectRecords(db,user);
  const drawings = await db.prepare('SELECT id,filename,size FROM client_drawings d WHERE '+readable('d.project_id','d.author_id','d.id')+' ORDER BY filename COLLATE NOCASE,id').bind(...readParams(user)).all();
  return reply({...accountView(user), drawings:drawings.results, runner:{online:!!lastSeenAt&&Date.parse(lastSeenAt)>Date.now()-90000,lastSeenAt},queuePaused:!!paused,runs:rows.map(row=>({...runView(row,user),...(row.status==='queued' && (row.user_id===user.id || capabilitiesFor(user).invite) ? {slot:row.queue_slot} : {})})),board,sharedBoard,projectRecords,guidance,evaluation:metricsView(rows)});
}

async function queue(request, db, user, tools) {
  const permissions = capabilitiesFor(user);
  if (!permissions.submit) fail(403,'forbidden','Your role cannot start review runs.');
  const body = await tools.body(request);
  const kind = body.kind;
  if (!['rfi','meeting','daily'].includes(kind)) fail(400,'invalid_kind','Choose a project workflow.');
  const title = string(body.title,'Run name',2,140);
  const clientRequestId = string(body.clientRequestId,'Request ID',1,100);
  const dataClassification = body.dataClassification;
  if (!['synthetic','authorized'].includes(dataClassification)) fail(400,'invalid_classification','Choose test records or authorized project records.');
  const payload = tools.validatePayload(kind,body.payload);
  if (kind==='rfi' && payload.mode!=='consolidation') fail(400,'invalid_mode','Submit a document consolidation batch.');
  if (body.shared===true && !permissions.share) fail(400,'invalid_share','This account cannot share runs with project reviewers.');
  const shareable = permissions.share && body.shared===true ? 1 : 0;
  if (body.useGuidance!==undefined && typeof body.useGuidance!=='boolean') fail(400,'invalid_guidance','Choose whether to use saved guidance.');
  const useGuidance = body.useGuidance===true;
  if (useGuidance && kind!=='rfi') fail(400,'invalid_guidance','Saved guidance is available for RFI runs.');
  // Keep old no-guidance request hashes valid, including retries across a release.
  const requestHash = await digest(json({kind,title,payload,dataClassification,shareable,...(useGuidance?{useGuidance}:{})}));
  const existing = async () => {
    const previous = await db.prepare('SELECT id,request_hash FROM jobs WHERE created_by=? AND client_request_id=?').bind(user.id,clientRequestId).first();
    if (!previous) return null;
    if (previous.request_hash!==requestHash) fail(409,'idempotency_conflict','This request ID belongs to a different run.');
    return tools.reply({run:runView(await getRun(db,user,previous.id),user)});
  };
  const duplicate = await existing();
  if (duplicate) return duplicate;
  const at = now(), runId = id('job'), inputHash = await digest(json(payload));
  let board = null;
  if (kind==='rfi') {
    board = await readClientBoard(db,user.id,shareable);
    validateBoardCapacity({...board,documents:combinedDocuments(board,payload.documents)});
  }
  const guidance = useGuidance?await guidanceSnapshot(db,user,shareable):null;
  const insert = db.prepare(`INSERT OR IGNORE INTO jobs(id,kind,title,data_classification,status,cohort,payload_json,input_sha256,request_hash,client_request_id,created_by,created_at,not_before,lesson_policy,lesson_release_id,lesson_version,lesson_snapshot_json)
    SELECT ?,?,?,?,'queued',?,?,?,?,?,?,?,?,'fixed',?,?,?
    WHERE (SELECT COUNT(*) FROM client_runs)<200 AND (SELECT COUNT(*) FROM client_runs WHERE user_id=?)<30
    AND (SELECT COUNT(*) FROM client_runs cr JOIN jobs j ON j.id=cr.job_id WHERE j.status IN ('queued','running'))<20
    AND (SELECT COUNT(*) FROM client_runs cr JOIN jobs j ON j.id=cr.job_id WHERE cr.user_id=? AND j.status IN ('queued','running'))<5`)
    .bind(runId,kind,title,dataClassification,useGuidance?'learning':'baseline',json(payload),inputHash,requestHash,clientRequestId,user.id,at,at,guidance?.id??null,guidance?.version??0,guidance?.snapshot??'[]',user.id,user.id);
  const statements = [insert, db.prepare('INSERT INTO client_runs(job_id,user_id,project_id,shareable,shared) SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM jobs WHERE id=?)').bind(runId,user.id,user.project_id,shareable,shareable,runId)];
  if (board) statements.push(db.prepare('INSERT INTO board_snapshots(job_id,board_version,state_json,created_at) SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM client_runs WHERE job_id=?)').bind(runId,board.version,json(board),at,runId));
  const saved = await db.batch(statements);
  if (!saved[0]?.meta?.changes) return await existing() || fail(429,'queue_capacity','The free queue is full for this account or site. Check pending runs before trying again.');
  return tools.reply({run:runView(await getRun(db,user,runId),user)},201);
}

async function shareRun(request, db, user, runId, tools) {
  const row = await getRun(db,user,runId), body = await tools.body(request);
  if (!capabilitiesFor(user).share || row.user_id!==user.id || !row.shareable || typeof body.shared!=='boolean') fail(403,'forbidden','Choose sharing when queueing the run. Private analysis can contain private project history.');
  await db.prepare('UPDATE client_runs SET shared=? WHERE job_id=? AND user_id=? AND shareable=1').bind(body.shared?1:0,runId,user.id).run();
  return tools.reply({run:runView(await getRun(db,user,runId),user)});
}

const currentDraftVersion = 'COALESCE((SELECT version FROM client_draft_edits WHERE job_id=?),0)=?';

async function saveDraft(request, db, user, runId, tools) {
  const row = await getRun(db,user,runId);
  if (!capabilitiesFor(user).respond) fail(403,'forbidden','Your role cannot edit drafts.');
  if (row.status!=='completed' || row.accepted_at) fail(409,'draft_closed','Only completed, unaccepted drafts can be edited.');
  const body = await tools.body(request);
  const options = new Map(draftFields(row.kind,parse(row.result_json)).map(field=>[field.index+'/'+field.key,field]));
  if (!Array.isArray(body.edits) || body.edits.length>options.size || json(body.edits).length>80000) fail(400,'invalid_edits','Choose valid draft fields.');
  const edits = [];
  for (const edit of body.edits) {
    const path = edit?.index+'/'+edit?.key, field = options.get(path);
    if (!field || edit.index!==field.index || typeof edit.value!=='string' || edit.value.includes('\0')) fail(400,'invalid_edits','Only draft wording can be edited.');
    options.delete(path);
    const value = edit.value.trim();
    if (field.choices && !Object.hasOwn(field.choices,value)) fail(400,'invalid_edits','Choose a valid '+field.label+'.');
    if (value.length>field.limit || (field.required && !value)) fail(400,'invalid_edits','Check the length of '+field.label+'.');
    if (value!==field.value) edits.push({index:field.index,key:field.key,value});
  }
  edits.sort((a,b)=>a.index-b.index || a.key.localeCompare(b.key));
  if (!Number.isSafeInteger(body.version) || body.version<0) fail(400,'invalid_version','Include the draft version.');
  if (json(edits)===(row.edits_json || '[]')) return tools.reply({version:row.draft_version});
  const updatedAt = new Date(Math.max(Date.now(),(Date.parse(row.review_at)||0)+1,(Date.parse(row.draft_at)||0)+1)).toISOString();
  const saved = await db.prepare(`INSERT INTO client_draft_edits(job_id,version,edits_json,editor_id,updated_at)
    SELECT ?,?,?,?,? FROM client_runs cr WHERE cr.job_id=? AND `+access+' AND '+currentDraftVersion+
    " AND NOT EXISTS(SELECT 1 FROM client_evaluations WHERE job_id=? AND (decision='accept' OR created_at>=?)) "+
    'ON CONFLICT(job_id) DO UPDATE SET version=excluded.version,edits_json=excluded.edits_json,editor_id=excluded.editor_id,updated_at=excluded.updated_at')
    .bind(runId,body.version+1,json(edits),user.id,updatedAt,runId,...accessParams(user),runId,body.version,runId,updatedAt).run();
  if (!saved.meta?.changes) fail(409,'draft_changed','The draft changed. Reopen it to edit the latest version.');
  return tools.reply({version:body.version+1});
}

async function reviewRun(request, db, user, runId, tools) {
  const row = await getRun(db,user,runId), body = await tools.body(request);
  if (row.status!=='completed' || row.own_review) fail(409,'invalid_state','Review each completed result once.');
  if (!['accept','revise'].includes(body.decision)) fail(400,'invalid_decision','Choose accept or needs changes.');
  const permissions = capabilitiesFor(user);
  if (!(body.decision==='accept' ? permissions.accept : permissions.respond)) fail(403,'forbidden','Your role cannot record this review decision.');
  const notes = body.notes ? string(body.notes,'Review note',1,3000) : '';
  const metrics = tools.validateMetrics(body.metrics);
  if ((body.version ?? 0)!==row.draft_version) fail(409,'draft_changed','Reopen the latest draft before reviewing it.');
  const reviewId = id('client_eval'), at = new Date(Math.max(Date.now(),Date.parse(row.draft_at)||0)).toISOString();
  const applied = body.decision==='accept' && row.user_id===user.id && row.kind==='rfi';
  const statements = [];
  let condition = ' AND '+currentDraftVersion;
  let conditionParams = [runId,row.draft_version];
  if (applied) {
    const frozen = await readFrozenBoard(db,runId);
    const before = await readClientBoard(db,user.id,row.shareable);
    if (frozen.version!==before.version) fail(409,'board_changed','Your saved project history changed. Run the batch again to accept it against the latest version.');
    const proposal = applyDraftEdits(row.kind,parse(row.result_json),parse(row.edits_json,[])), payload = parse(row.payload_json);
    const decisions = proposal.items.map(item=>({itemId:item.id,action:item.action}));
    const result = applyConsolidation(before,payload,proposal,{expectedVersion:frozen.version,clientMutationId:reviewId,notes,decisions},{jobId:runId,newId:id,at});
    statements.push(db.prepare('INSERT INTO client_boards(user_id,shareable,version,mutation_id,state_json) SELECT ?,?,?,?,? WHERE (?=0 OR EXISTS(SELECT 1 FROM client_boards WHERE user_id=? AND shareable=?)) AND '+currentDraftVersion+" AND NOT EXISTS(SELECT 1 FROM client_evaluations WHERE job_id=? AND reviewer_id=? AND (decision='accept' OR created_at>=?)) ON CONFLICT(user_id,shareable) DO UPDATE SET version=excluded.version,mutation_id=excluded.mutation_id,state_json=excluded.state_json WHERE version=?").bind(user.id,row.shareable,result.board.version,reviewId,json(result.board),before.version,user.id,row.shareable,runId,row.draft_version,runId,user.id,row.draft_at || '',before.version));
    condition += ' AND EXISTS(SELECT 1 FROM client_boards WHERE user_id=? AND shareable=? AND mutation_id=?)';
    conditionParams.push(user.id,row.shareable,reviewId);
  }
  statements.push(db.prepare('INSERT INTO client_evaluations(id,job_id,reviewer_id,decision,notes,metrics_json,created_at,applied) SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM client_runs cr WHERE cr.job_id=? AND '+access+')'+condition+" ON CONFLICT(job_id,reviewer_id) DO UPDATE SET decision=excluded.decision,notes=excluded.notes,metrics_json=excluded.metrics_json,created_at=excluded.created_at,applied=excluded.applied WHERE client_evaluations.decision='revise' AND client_evaluations.created_at<?").bind(reviewId,runId,user.id,body.decision,notes,json(metrics),at,applied?1:0,runId,...accessParams(user),...conditionParams,row.draft_at || ''));
  let results;
  try { results = await db.batch(statements); }
  catch (error) {
    if (/UNIQUE constraint.*client_evaluations/i.test(error.message)) fail(409,'already_reviewed','You already reviewed this run.');
    throw error;
  }
  if (!results.at(-1)?.meta?.changes) fail(409,'review_changed','The run or project history changed. Refresh before reviewing it.');
  const current = await getRun(db,user,runId);
  return tools.reply({run:runView(current,user),review:{decision:body.decision,notes,metrics,createdAt:at,applied}},201);
}

export async function handleClient(request, env, route, tools) {
  const db = env.CAPSTONE_DB, method = request.method;
  const name = route.slice(CLIENT_PREFIX.length);
  if (method==='POST' && name==='/signup') return signUp(request,env,tools);
  if (method==='POST' && name==='/login') return signIn(request,env,tools);
  if (method==='POST' && name==='/logout') {
    const token = sessionToken(request);
    if (token) await db.prepare('DELETE FROM client_sessions WHERE token_hash=?').bind(await digest(token)).run();
    return setSessionCookie(request,tools.reply({signedOut:true}),'',0);
  }
  const user = await withMemberships(db,()=>withAccessSchema(db,()=>userFor(request,db)));
  if (name==='/account' && method==='GET') return tools.reply(await settings(db,user));
  if (name==='/account' && method==='POST') {
    await saveProfile(db,user,string((await tools.body(request)).name,'Display name',2,100));
    return tools.reply({saved:true});
  }
  if (name==='/account/projects' && method==='POST') {
    await manageProject(db,user,await tools.body(request),await digest(sessionToken(request)),{fail,digest,string});
    return tools.reply({saved:true});
  }
  if (!user.active && name==='/dashboard' && method==='GET') return tools.reply(accountView(user));
  if (!user.active) fail(403,'no_project','Join or create a project in Account settings.');
  const expected=request.headers.get('X-Field-Project');
  if (method!=='GET' && expected && expected!==user.project_id) fail(409,'project_changed','Your active project changed. Refresh before saving.');
  return authenticated(request,db,user,name,method,tools);
}

async function authenticated(request,db,user,name,method,tools) {
  if (name==='/access' && method==='GET') return accessDirectory(db,user,tools.reply);
  if (name==='/access' && method==='POST') return saveAccess(db,user,await tools.body(request),tools.reply,fail);
  if (name==='/member-role' && method==='POST') return changeRole(db,user,await tools.body(request),tools.reply,fail);
  if (name==='/project-name' && method==='POST') {
    if (!capabilitiesFor(user).invite) fail(403,'forbidden','Only GC managers can rename the project.');
    const title = string((await tools.body(request)).name,'Project name',2,120);
    await db.prepare('UPDATE client_projects SET name=? WHERE id=?').bind(title,user.project_id).run();
    return tools.reply({name:title});
  }
  if (name==='/drawings' && method==='POST') {
    if (!(memberRole(user).family==='architect' || capabilitiesFor(user).invite)) fail(403,'forbidden','Only architects and GC managers can upload drawings.');
    return saveDrawing(request,db,user,{reply:tools.reply,fail});
  }
  const drawingMatch = name.match(/^\/drawings\/(drawing_[a-f0-9-]+)$/);
  if (drawingMatch && method==='GET') return openDrawing(db,user,drawingMatch[1],fail);
  if (method==='POST' && name==='/queue-control') return queueAction(request,db,user,tools);
  if (method==='GET' && name==='/dashboard') return dashboard(db,user,tools.reply);
  if (method==='POST' && name==='/runs') return queue(request,db,user,tools);
  if (method==='POST' && name==='/invites') return invite(request,db,user,tools);
  if (method==='POST' && name==='/project-records') return addProjectRecord(request,db,user,tools);
  const recordMatch = name.match(/^\/project-records\/(record[-_][A-Za-z0-9_-]+)$/);
  if (method==='GET' && recordMatch) return readProjectRecord(db,user,recordMatch[1],tools.reply);
  const guidanceMatch = name.match(/^\/guidance\/(guidance_[A-Za-z0-9-]+)\/archive$/);
  if (method==='POST' && guidanceMatch) return archiveGuidance(db,user,guidanceMatch[1],tools.reply);
  const match = name.match(/^\/runs\/(job_[A-Za-z0-9-]+)(?:\/(review|share|guidance|draft))?$/);
  if (match) {
    const [,runId,action] = match;
    if (method==='GET' && !action) {
      const row = await getRun(db,user,runId);
      const recorded = parse(row.provenance_json,{});
      const provenance = Object.fromEntries(['model','modelDigest','backend','policy','engineVersion','jobInputSha256'].filter(key=>typeof recorded[key]==='string').map(key=>[key,recorded[key]]));
      const guidance = row.user_id===user.id ? parse(row.lesson_snapshot_json,[]).map(lesson=>({id:lesson.id,text:lesson.text,version:lesson.version,createdAt:lesson.approvedAt})) : [];
      const original = parse(row.result_json);
      const result = row.draft_version ? applyDraftEdits(row.kind,original,parse(row.edits_json)) : original;
      return tools.reply({run:{...runView(row,user),payload:parse(row.payload_json),result,originalResult:row.draft_version ? original : null,canEdit:row.status==='completed' && !!original && !row.accepted_at && capabilitiesFor(user).respond,editedBy:row.editor_name,provenance,guidance},review:reviewView(row)});
    }
    if (method==='POST' && action==='share') return shareRun(request,db,user,runId,tools);
    if (method==='POST' && action==='review') return reviewRun(request,db,user,runId,tools);
    if (method==='POST' && action==='draft') return saveDraft(request,db,user,runId,tools);
    if (method==='POST' && action==='guidance') return publishGuidance(request,db,user,runId,tools);
  }
  fail(404,'not_found','Client endpoint not found.');
}
