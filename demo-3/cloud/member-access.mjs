import {accessRole, accessRoles, trades} from '../public/client/project-roles.mjs';

const schema = `CREATE TABLE IF NOT EXISTS client_item_access (
  project_id TEXT NOT NULL REFERENCES client_projects(id), item_id TEXT NOT NULL,
  people TEXT NOT NULL, roles TEXT NOT NULL, version INTEGER NOT NULL,
  PRIMARY KEY(project_id,item_id)
)`;

export async function withAccessSchema(db, action) {
  try { return await action(); }
  catch (error) {
    if (!/no such table: (?:main\.)?client_item_access\b/i.test(String(error)+' '+String(error.cause))) throw error;
    await db.prepare(schema).run();
    return action();
  }
}

const baseRole = user => user.role_key ?? (user.role === 'gc' ? 'gc_manager' : 'sub_lead');
export const isManager = user => baseRole(user) === 'gc_manager';
const roleOf = user => accessRole(baseRole(user),user.trade);

// Every list, detail, PDF download and review mutation uses this same policy.
export const readable = (project, owner, item) => `(${project}=? AND (${owner}=? OR ?=1 OR EXISTS(
  SELECT 1 FROM client_item_access acl WHERE acl.project_id=${project} AND acl.item_id=${item}
  AND (? IN (SELECT value FROM json_each(acl.people)) OR ? IN (SELECT value FROM json_each(acl.roles)))
)))`;
export const readParams = user => [user.project_id,user.id,Number(isManager(user)),user.id,roleOf(user)];

const items = `SELECT cr.project_id,cr.job_id AS id,cr.user_id AS owner,j.kind,j.title,j.data_classification AS classification FROM client_runs cr JOIN jobs j ON j.id=cr.job_id
  UNION ALL SELECT project_id,id,author_id,kind,title,classification FROM client_project_records
  UNION ALL SELECT project_id,id,author_id,'drawing',filename,NULL FROM client_drawings`;
const peopleQuery = `SELECT u.id,a.name,a.email,u.role,u.trade,r.role_key,COALESCE(m.active,1) AS active FROM client_users u
  LEFT JOIN client_memberships m ON m.member_id=u.id JOIN client_users a ON a.id=COALESCE(m.account_id,u.id)
  LEFT JOIN client_member_roles r ON r.user_id=u.id WHERE u.project_id=? ORDER BY u.name COLLATE NOCASE,u.id`;

export async function accessDirectory(db,user,reply) {
  const manager = isManager(user);
  const [people,available] = await db.batch([
    db.prepare(peopleQuery).bind(user.project_id),
    db.prepare(`SELECT i.*,a.people,a.roles,COALESCE(a.version,0) AS version FROM (${items}) i
      LEFT JOIN client_item_access a ON a.project_id=i.project_id AND a.item_id=i.id
      WHERE ${readable('i.project_id','i.owner','i.id')} ORDER BY i.title COLLATE NOCASE,i.id`).bind(...readParams(user))
  ]);
  const roster = people.results, connected = new Set([user.id]);
  const documents = available.results.map(row => {
    const assigned = JSON.parse(row.people || '[]'), roles = JSON.parse(row.roles || '[]');
    const readers = roster.filter(person => person.active && person.id !== row.owner &&
      (isManager(person) || assigned.includes(person.id) || roles.includes(roleOf(person))) &&
      (manager || user.id===row.owner || user.id===person.id)).map(p=>p.id);
    connected.add(row.owner);
    for (const id of readers) connected.add(id);
    return {id:row.id,kind:row.kind,title:row.title,classification:row.classification,owner:row.owner,readers,
      ...(manager ? {people:assigned,roles,version:row.version} : {})};
  });
  const members = roster.filter(p=>(p.active && (manager || isManager(p))) || connected.has(p.id)).map(p=>({
    id:p.id,name:p.name,active:!!p.active,role:roleOf(p),roleLabel:accessRoles[roleOf(p)],trade:p.trade,
    ...(manager ? {email:p.email} : {})
  }));
  return reply({members,items:documents});
}

export async function saveAccess(db,user,body,reply,fail) {
  if (!isManager(user)) fail(403,'forbidden','Only a GC manager can change project access.');
  const {itemId,people,roles,version} = body;
  if (typeof itemId!=='string' || !Array.isArray(people) || people.length>200 || !Array.isArray(roles) ||
      roles.length>Object.keys(accessRoles).length || !Number.isSafeInteger(version) || version<0 ||
      people.some(id=>typeof id!=='string') || roles.some(k=>typeof k!=='string' || !Object.hasOwn(accessRoles,k) || k==='gc_manager'))
    fail(400,'invalid_access','Choose project members or roles for this item.');
  const item = await db.prepare(`SELECT owner FROM (${items}) WHERE project_id=? AND id=?`).bind(user.project_id,itemId).first();
  if (!item) fail(404,'not_found','Project item unavailable.');
  const roster = (await db.prepare(peopleQuery).bind(user.project_id).all()).results;
  if (people.some(id=>!roster.some(p=>p.active && p.id===id && p.id!==item.owner && !isManager(p))))
    fail(400,'invalid_member','Choose a teammate who can receive additional access.');
  const result = await db.prepare(`INSERT INTO client_item_access(project_id,item_id,people,roles,version)
    SELECT ?,?,?,?,? WHERE ?=COALESCE((SELECT version FROM client_item_access WHERE project_id=? AND item_id=?),0)
    ON CONFLICT(project_id,item_id) DO UPDATE SET people=excluded.people,roles=excluded.roles,version=excluded.version`)
    .bind(user.project_id,itemId,JSON.stringify([...new Set(people)]),JSON.stringify([...new Set(roles)]),version+1,version,user.project_id,itemId).run();
  if (!result.meta.changes) fail(409,'access_changed','Another manager changed access. Reopen this item to see the latest choices.');
  return reply({saved:true});
}

export async function changeRole(db,user,body,reply,fail) {
  if (!isManager(user)) fail(403,'forbidden','Only a GC manager can assign roles.');
  const {memberId,role,previousRole} = body;
  if (typeof memberId!=='string' || typeof role!=='string' || !Object.hasOwn(accessRoles,role) || role==='gc_manager')
    fail(400,'invalid_role','Choose a member role.');
  const roster = (await db.prepare(peopleQuery).bind(user.project_id).all()).results;
  const target = roster.find(p=>p.active && p.id===memberId);
  if (!target) fail(404,'not_found','Member unavailable.');
  if (isManager(target)) fail(403,'forbidden','GC managers keep their project-wide access.');
  if (roleOf(target)!==previousRole) fail(409,'role_changed','Reopen this member to see their current role.');
  const specialized = Object.hasOwn(trades,role), key = specialized ? 'sub_field' : role;
  const trade = specialized ? trades[role] : key.startsWith('sub_') && !Object.values(trades).includes(target.trade) ? target.trade : '';
  const updated = await db.batch([
    db.prepare(`INSERT INTO client_member_roles(user_id,role_key) SELECT ?,? WHERE EXISTS(
      SELECT 1 FROM client_users u LEFT JOIN client_member_roles m ON m.user_id=u.id
      WHERE u.id=? AND u.project_id=? AND u.trade=? AND m.role_key IS ?)
      ON CONFLICT(user_id) DO UPDATE SET role_key=excluded.role_key`)
      .bind(memberId,key,memberId,user.project_id,target.trade,target.role_key ?? null),
    db.prepare('UPDATE client_users SET role=?,trade=? WHERE changes()=1 AND id=? AND project_id=?')
      .bind(key.startsWith('gc_')?'gc':'sub',trade,memberId,user.project_id)
  ]);
  if (!updated[0].meta.changes) fail(409,'role_changed','Reopen this member to see their current role.');
  return reply({saved:true});
}
