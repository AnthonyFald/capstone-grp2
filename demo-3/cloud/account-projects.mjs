import {accessRole,accessRoles} from '../public/client/project-roles.mjs';

// Each project has its own member ID so existing ownership, boards and ACLs
// continue to refer to the same person in the same project. An original login
// is its own first member. Only additional or changed memberships need a row.
export const membershipSchema = `CREATE TABLE IF NOT EXISTS client_memberships (
  member_id TEXT PRIMARY KEY REFERENCES client_users(id),
  account_id TEXT NOT NULL REFERENCES client_users(id),
  project_id TEXT NOT NULL REFERENCES client_projects(id),
  active INTEGER NOT NULL CHECK(active IN (0,1)),
  visited TEXT NOT NULL,
  UNIQUE(account_id,project_id)
)`;

export async function withMemberships(db,action) {
  try { return await action(); }
  catch (error) {
    if (!/no such table: (?:main\.)?client_memberships\b/i.test(String(error)+' '+String(error.cause))) throw error;
    await db.prepare(membershipSchema).run();
    return action();
  }
}

export const memberFields = `u.id,u.project_id,a.name,a.email,u.role,u.trade,r.role_key,
  a.id AS account_id,p.name AS project_name,COALESCE(m.active,1) AS active`;
export const memberTables = `client_users u LEFT JOIN client_memberships m ON m.member_id=u.id
  JOIN client_users a ON a.id=COALESCE(m.account_id,u.id)
  JOIN client_projects p ON p.id=u.project_id LEFT JOIN client_member_roles r ON r.user_id=u.id`;

export async function projectsFor(db,accountId) {
  const {results}=await db.prepare(`SELECT ${memberFields} FROM ${memberTables}
    WHERE a.id=? AND COALESCE(m.active,1)=1 ORDER BY m.visited DESC,p.name,u.id`).bind(accountId).all();
  return results;
}
export async function settings(db,user) {
  const members=await projectsFor(db,user.account_id);
  return {name:user.name,email:user.email,projects:members.map(m=>({
    id:m.project_id,name:m.project_name,current:m.id===user.id,
    roleLabel:accessRoles[accessRole(m.role_key ?? (m.role==='gc'?'gc_manager':'sub_lead'),m.trade)]
  }))};
}

export async function saveProfile(db,user,name) {
  await db.prepare(`UPDATE client_users SET name=? WHERE id=? OR id IN
    (SELECT member_id FROM client_memberships WHERE account_id=?)`).bind(name,user.account_id,user.account_id).run();
}

export async function manageProject(db,user,body,tokenHash,{fail,digest,string}) {
  const {action}=body,at=new Date().toISOString(),account=user.account_id;
  if (action==='switch' || action==='leave') {
    const project=await db.prepare(`SELECT ${memberFields} FROM ${memberTables}
      WHERE a.id=? AND p.id=? AND COALESCE(m.active,1)=1`).bind(account,String(body.projectId||'')).first();
    if (!project) fail(404,'not_found','This project is unavailable.');
    if (action==='switch') {
      const result=await db.batch([
        db.prepare(`INSERT INTO client_memberships(member_id,account_id,project_id,active,visited)
          SELECT ?,?,?,1,? WHERE NOT EXISTS(SELECT 1 FROM client_memberships WHERE member_id=? AND active=0)
          ON CONFLICT(member_id) DO UPDATE SET visited=excluded.visited`).bind(project.id,account,project.project_id,at,project.id),
        db.prepare('UPDATE client_sessions SET user_id=? WHERE token_hash=? AND changes()=1').bind(project.id,tokenHash)
      ]);
      if (!result[0].meta.changes) fail(409,'changed','Refresh your project list.');
    } else {
      // Preserve project ownership while other people still rely on the workspace.
      const leave=await db.prepare(`WITH roster AS (
        SELECT u.id,COALESCE(r.role_key,CASE u.role WHEN 'gc' THEN 'gc_manager' ELSE 'sub_lead' END) AS role
        FROM ${memberTables} WHERE p.id=? AND COALESCE(m.active,1)=1)
        INSERT INTO client_memberships(member_id,account_id,project_id,active,visited)
        SELECT ?,?,?,0,? WHERE NOT EXISTS(SELECT 1 FROM roster WHERE id=? AND role='gc_manager')
          OR NOT EXISTS(SELECT 1 FROM roster WHERE id<>?)
          OR EXISTS(SELECT 1 FROM roster WHERE id<>? AND role='gc_manager')
        ON CONFLICT(member_id) DO UPDATE SET active=0,visited=excluded.visited`)
        .bind(project.project_id,project.id,account,project.project_id,at,project.id,project.id,project.id).run();
      if (!leave.meta.changes) fail(409,'manager_required','Invite another GC manager and have them join before leaving this team.');
    }
    return;
  }
  let projectId,role,trade='',invitation;
  if (action==='create') {
    projectId='project_'+(body.requestId ? await digest(account+':'+string(body.requestId,'Request ID',36,36)) : crypto.randomUUID()); role='gc_manager';
  } else if (action==='join') {
    const code=string(body.inviteCode,'Invitation code',55,55);
    invitation=await db.prepare(`SELECT i.*,COALESCE(r.role_key,'sub_lead') AS role_key FROM client_invites i
      LEFT JOIN client_invite_roles r ON r.code_hash=i.code_hash
      WHERE i.code_hash=? AND i.email=? AND i.used_by IS NULL AND i.expires_at>?`).bind(await digest(code),user.email,at).first();
    if (!invitation) fail(400,'invalid_invite','This invitation is unavailable for your email address.');
    projectId=invitation.project_id;role=invitation.role_key;trade=invitation.trade;
  } else fail(400,'invalid_action','Choose a project action.');

  const existing=await db.prepare(`SELECT ${memberFields} FROM ${memberTables} WHERE a.id=? AND p.id=?`).bind(account,projectId).first();
  if (action==='create' && existing?.active) {
    return manageProject(db,user,{action:'switch',projectId},tokenHash,{fail,digest,string});
  }
  if (existing?.active) fail(409,'already_joined','This project is already in your account.');
  const member=existing?.id ?? 'client_'+crypto.randomUUID();
  const family=role.startsWith('gc_')?'gc':'sub';
  const statements=[];
  if (invitation) {
    statements.push(db.prepare('UPDATE client_invites SET used_by=? WHERE code_hash=? AND used_by IS NULL AND expires_at>?').bind(member,invitation.code_hash,at));
  } else {
    statements.push(db.prepare('INSERT OR IGNORE INTO client_projects(id,name,created_at) SELECT ?,?,? WHERE (SELECT COUNT(*) FROM client_projects)<200').bind(projectId,string(body.name,'Project name',2,120),at));
  }
  // Every following write depends on the claim succeeding inside this batch.
  if (existing) {
    statements.push(db.prepare('UPDATE client_users SET role=?,trade=? WHERE id=? AND changes()=1').bind(family,trade,member));
  } else {
    statements.push(db.prepare(`INSERT INTO client_users(id,project_id,name,email,role,trade,password_salt,password_hash,created_at)
      SELECT ?,?,name,?,?,?,'','',? FROM client_users WHERE id=? AND changes()=1`)
      .bind(member,projectId,member,family,trade,at,account));
  }
  statements.push(
    db.prepare(`INSERT INTO client_member_roles(user_id,role_key) SELECT ?,? WHERE changes()=1
      ON CONFLICT(user_id) DO UPDATE SET role_key=excluded.role_key`).bind(member,role),
    db.prepare(`INSERT INTO client_memberships(member_id,account_id,project_id,active,visited) SELECT ?,?,?,1,? WHERE changes()=1
      ON CONFLICT(member_id) DO UPDATE SET active=1,visited=excluded.visited`).bind(member,account,projectId,at),
    db.prepare('UPDATE client_sessions SET user_id=? WHERE token_hash=? AND changes()=1').bind(member,tokenHash)
  );
  try {
    const result=await db.batch(statements);
    if (!result[0].meta.changes) fail(409,'unavailable',invitation?'The invitation has already been used.':'The demo project limit has been reached.');
  } catch (error) {
    if (/UNIQUE constraint.*client_memberships/i.test(String(error)+' '+String(error.cause))) fail(409,'already_joined','This project is already in your account.');
    throw error;
  }
}
