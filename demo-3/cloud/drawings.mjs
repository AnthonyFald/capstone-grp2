import {readable,readParams} from './member-access.mjs';
export const drawingLimit = 5 * 1024 * 1024;
const chunkSize = 96 * 1024;

// Each D1 row stays below its size limit. The metadata and every chunk commit together.
export async function saveDrawing(request, db, user, {reply, fail}) {
  const name = new URL(request.url).searchParams.get('filename') || '';
  if (!/\.pdf$/i.test(name) || name.length > 220 || /[\x00-\x1f\x7f/\\]/.test(name)) {
    fail(400, 'invalid_filename', 'Choose a PDF with a valid filename.');
  }
  if (request.headers.get('Content-Type') !== 'application/pdf') fail(415, 'pdf_required', 'Choose a PDF drawing.');
  const reader = request.body?.getReader();
  if (!reader) fail(400, 'empty_file', 'Choose a PDF drawing.');
  const pieces = [];
  let size = 0;
  while (true) {
    const {value, done} = await reader.read();
    if (done) break;
    size += value.length;
    if (size > drawingLimit) {
      await reader.cancel();
      fail(413, 'drawing_size', 'Choose a PDF up to 5 MB.');
    }
    pieces.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const piece of pieces) { bytes.set(piece, offset); offset += piece.length; }
  if (new TextDecoder().decode(bytes.subarray(0, 5)) !== '%PDF-') fail(400, 'invalid_pdf', 'This file needs a PDF header.');
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
  const existing = () => db.prepare('SELECT id FROM client_drawings d WHERE sha256=? AND '+readable('d.project_id','d.author_id','d.id')).bind(hash,...readParams(user)).first();
  const saved = await existing();
  if (saved) return reply({id:saved.id, existing:true});
  const id = 'drawing_' + crypto.randomUUID();
  const statements = [db.prepare(`INSERT OR IGNORE INTO client_drawings(id,project_id,author_id,filename,size,sha256,created_at)
    SELECT ?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM client_drawings WHERE project_id=?) < 80
    AND (SELECT COALESCE(SUM(size),0) FROM client_drawings WHERE project_id=?) + ? <= 67108864
    AND (SELECT COALESCE(SUM(size),0) FROM client_drawings) + ? <= 268435456`)
    .bind(id,user.project_id,user.id,name,size,hash,new Date().toISOString(),user.project_id,user.project_id,size,size)];
  for (let start=0; start<size; start+=chunkSize) {
    const part = bytes.subarray(start, start + chunkSize);
    let binary = '';
    for (let i=0; i<part.length; i+=8192) binary += String.fromCharCode(...part.subarray(i,i+8192));
    statements.push(db.prepare('INSERT INTO client_drawing_chunks(drawing_id,position,content) SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM client_drawings WHERE id=?)')
      .bind(id,start,btoa(binary),id));
  }
  const [insert] = await db.batch(statements);
  if (insert.meta.changes) return reply({id, existing:false},201);
  const concurrent = await existing();
  if (concurrent) return reply({id:concurrent.id, existing:true});
  fail(429,'drawing_capacity','This drawing could not be added. Ask a GC manager to check the drawing library and storage limit.');
}

export async function openDrawing(db, user, id, fail) {
  const drawing = await db.prepare('SELECT filename,size FROM client_drawings d WHERE id=? AND '+readable('d.project_id','d.author_id','d.id')).bind(id,...readParams(user)).first();
  if (!drawing) fail(404,'not_found','Drawing not found.');
  const {results} = await db.prepare('SELECT position,content FROM client_drawing_chunks WHERE drawing_id=? ORDER BY position').bind(id).all();
  const bytes = new Uint8Array(drawing.size);
  for (const row of results) {
    const part = atob(row.content);
    for (let i=0; i<part.length; i++) bytes[row.position+i] = part.charCodeAt(i);
  }
  return new Response(bytes, {headers:{
    'Content-Type':'application/pdf', 'Content-Length':String(bytes.length),
    'Content-Disposition':"inline; filename*=UTF-8''"+encodeURIComponent(drawing.filename).replace(/'/g,'%27'),
    'Cache-Control':'private, no-store', 'X-Content-Type-Options':'nosniff',
    'Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'"
  }});
}
