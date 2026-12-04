const schema = [
  'CREATE TABLE IF NOT EXISTS client_queue_pauses (project_id TEXT PRIMARY KEY REFERENCES client_projects(id))',
  'CREATE TABLE IF NOT EXISTS client_queue_order (job_id TEXT PRIMARY KEY REFERENCES client_runs(job_id), slot TEXT NOT NULL)'
];

// D1 batches are atomic, so retrying a missing-table failure cannot repeat a partial claim.
export async function withQueueSchema(db, operation) {
  try {
    return await operation();
  } catch (error) {
    if (!/no such table: (?:main\.)?client_queue_(?:pauses|order)\b/i.test(String(error)+' '+String(error.cause))) throw error;
    await db.batch(schema.map(sql => db.prepare(sql)));
    return operation();
  }
}

export const queueSlot = alias => `COALESCE((SELECT slot FROM client_queue_order WHERE job_id=${alias}.id), ${alias}.not_before || '|' || ${alias}.created_at || '|' || ${alias}.id)`;
export const eligibleProject = 'NOT EXISTS(SELECT 1 FROM client_runs cr JOIN client_queue_pauses p ON cr.project_id=p.project_id WHERE cr.job_id=jobs.id)';
export const effectiveAttempts = "(attempt_count - (SELECT COUNT(*) FROM job_attempts a WHERE a.job_id=jobs.id AND a.status='paused'))";

export async function setQueuePaused(db, projectId, paused) {
  if (!paused) {
    await withQueueSchema(db, () => db.prepare('DELETE FROM client_queue_pauses WHERE project_id=?').bind(projectId).run());
    return;
  }
  const projectJobs = 'SELECT job_id FROM client_runs WHERE project_id=?';
  await withQueueSchema(db, () => db.batch([
    db.prepare('INSERT OR IGNORE INTO client_queue_pauses(project_id) VALUES(?)').bind(projectId),
    db.prepare(`UPDATE job_attempts SET status='paused',ended_at=? WHERE status='running' AND job_id IN (${projectJobs})`).bind(new Date().toISOString(),projectId),
    db.prepare(`UPDATE jobs SET status='queued',stage='Queued to restart',claimed_by=NULL,lease_token_hash=NULL,lease_expires_at=NULL
      WHERE status='running' AND id IN (${projectJobs})`).bind(projectId)
  ]));
}

export async function swapQueueSlots(db, first, second) {
  // Materialize both old positions before changing either one. Reject stale orders or claims.
  const result = await db.prepare(`WITH pair AS MATERIALIZED (
    SELECT j.id,${queueSlot('j')} AS slot FROM jobs j WHERE j.status='queued' AND j.id IN (?,?)
  )
  INSERT INTO client_queue_order(job_id,slot)
  SELECT a.id,b.slot FROM pair a JOIN pair b ON a.id<>b.id
  WHERE (SELECT slot FROM pair WHERE id=?)=? AND (SELECT slot FROM pair WHERE id=?)=?
  ON CONFLICT(job_id) DO UPDATE SET slot=excluded.slot`)
    .bind(first.id,second.id,first.id,first.slot,second.id,second.slot).run();
  return result.meta?.changes===2;
}

export async function reorderQueueSlots(db, items, user, manager) {
  // Permute only the slots these waiting jobs already occupy, including when
  // another project's work is interleaved. Verify the snapshot in the same write.
  const slots = items.map(item => item.slot).sort();
  const values = items.map(() => '(?,?,?)').join(',');
  const bindings = items.flatMap((item,i) => [item.id,item.slot,slots[i]]);
  const result = await db.prepare(`WITH requested(id,previous,next) AS (VALUES ${values}),
    verified AS MATERIALIZED (
      SELECT COUNT(*) AS matches FROM requested r JOIN jobs j ON j.id=r.id
      JOIN client_runs cr ON cr.job_id=j.id
      WHERE j.status='queued' AND ${queueSlot('j')}=r.previous AND cr.project_id=?
      AND (cr.user_id=? OR (cr.shared=1 AND ?=1))
    )
    INSERT INTO client_queue_order(job_id,slot)
    SELECT id,next FROM requested WHERE (SELECT matches FROM verified)=?
    ON CONFLICT(job_id) DO UPDATE SET slot=excluded.slot`)
    .bind(...bindings,user.project_id,user.id,Number(manager),items.length).run();
  return result.meta?.changes===items.length;
}
