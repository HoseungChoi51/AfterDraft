import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { config } from '../config.js';
import { db, now, row, rows } from '../db/index.js';
import { importSource } from '../ingest/index.js';
import { beginWriterApply, endWriterApply } from '../models/writer-activity.js';
import type { DiscussionDeletionPreview } from './deletion.js';

const app=await buildApp();app.log.level='silent';
let headers:{cookie:string;'x-csrf-token':string};
beforeAll(async()=>{
  const login=await app.inject({method:'POST',url:'/api/auth/login',remoteAddress:'127.0.0.89',payload:{password:'test-owner-password'}});
  expect(login.statusCode).toBe(200);
  headers={cookie:login.cookies.map(item=>`${item.name}=${item.value}`).join('; '),'x-csrf-token':login.cookies.find(item=>item.name==='profread_csrf')!.value};
});
afterAll(async()=>{await app.close();});
const hash=(data:Buffer|string)=>createHash('sha256').update(data).digest('hex');

async function fixture(){
  const imported=await importSource({buffer:Buffer.from(`<title>Deletion ${randomUUID()}</title><p>Preserved article source.</p>`),filename:'discussion.html',mimeType:'text/html'});
  const documentId=imported.documentId!,versionId=imported.versionId!,time=now();expect(documentId).toBeTruthy();
  const version=row<{sanitized_html_path:string}>('SELECT sanitized_html_path FROM document_versions WHERE id=?',versionId)!;
  const pdfId=randomUUID(),directory=join(config.dataDir,'pdf',pdfId);await mkdir(directory,{recursive:true});
  const source=Buffer.from('%PDF-1.7\nimmutable deletion fixture original'),pdf=Buffer.from('%PDF-1.7\nimmutable selected pages');
  const sourcePath=join(directory,'source.pdf'),pdfPath=join(directory,'reading.pdf');await writeFile(sourcePath,source);await writeFile(pdfPath,pdf);
  db.prepare(`INSERT INTO document_representations(id,document_version_id,kind,status,source_hash,source_path,pdf_hash,pdf_path,source_page_start,source_page_end,page_count,created_at,updated_at)VALUES(?,?,'pdf','ready',?,?,?,?,22,22,1,?,?)`).run(pdfId,versionId,hash(source),sourcePath,hash(pdf),pdfPath,time,time);
  const htmlAnchor=randomUUID(),pdfAnchor=randomUUID(),block=row<{id:string;start_offset:number;end_offset:number}>('SELECT id,start_offset,end_offset FROM blocks WHERE document_version_id=? ORDER BY ordinal LIMIT 1',versionId)!;
  db.prepare(`INSERT INTO anchors(id,document_version_id,block_id,exact_quote,prefix_text,suffix_text,start_offset,end_offset,block_type,created_at)VALUES(?,?,?,'Preserved article source.','','',?,?,'text',?)`).run(htmlAnchor,versionId,block.id,block.start_offset,block.end_offset,time);
  const selector={kind:'pdf-region',representationId:pdfId,sourceHash:hash(source),extractionRevision:0,exact:'',segments:[{page:1,quads:[[0,0,20,0,20,10,0,10]]}]};
  db.prepare(`INSERT INTO anchors(id,document_version_id,block_id,exact_quote,prefix_text,suffix_text,start_offset,end_offset,block_type,representation_id,selector_json,created_at)VALUES(?,?,'','','','',0,0,'pdf-region',?,?,?)`).run(pdfAnchor,versionId,pdfId,JSON.stringify(selector),time);
  return{documentId,versionId,htmlAnchor,pdfAnchor,pdfId,selector,files:[version.sanitized_html_path,sourcePath,pdfPath]};
}
type Fixture=Awaited<ReturnType<typeof fixture>>;
async function thread(f:Fixture,options:{anchorId?:string;parentMessageId?:string;representationId?:string}={}){
  const created=await app.inject({method:'POST',url:'/api/threads',headers,payload:{documentId:f.documentId,title:'Entry to study',...options}});
  expect(created.statusCode,created.body).toBe(201);const id=created.json<{id:string}>().id;
  const messages:string[]=[];
  for(const role of ['user','assistant']){
    const response=await app.inject({method:'POST',url:`/api/threads/${id}/messages`,headers,payload:{role,content:`${role} passage ${randomUUID()}`}});
    expect(response.statusCode).toBe(201);messages.push(response.json<{id:string}>().id);
  }
  return{id,messages,answer:messages[1]!};
}
async function preview(id:string){
  const response=await app.inject({url:`/api/threads/${id}/deletion`,headers});expect(response.statusCode,response.body).toBe(200);
  return response.json<DiscussionDeletionPreview>();
}
const remove=(id:string,confirmation:DiscussionDeletionPreview)=>app.inject({method:'DELETE',url:`/api/threads/${id}`,headers,payload:{confirmationToken:confirmation.confirmationToken}});
function run(threadId:string,status='completed'){
  const id=randomUUID(),time=now();
  db.prepare(`INSERT INTO model_runs(id,thread_id,request_id,action,profile,routing_reason,context_tier,status,created_at)VALUES(?,?,?,'explain','standard','deletion test','canonical',?,?)`).run(id,threadId,randomUUID(),status,time);
  db.prepare('INSERT INTO model_attempts(id,model_run_id,model_id,provider_id,attempt,status,started_at)VALUES(?,?,?,?,1,?,?)').run(randomUUID(),id,'test-model','test-provider',status,time);
  db.prepare('INSERT INTO citations(id,model_run_id,title,url)VALUES(?,?,?,?)').run(randomUUID(),id,'Reference','https://example.test/source');
  db.prepare('INSERT INTO tool_events(id,model_run_id,event_type,tool_name,payload_json,created_at)VALUES(?,?,?,?,?,?)').run(randomUUID(),id,'result','search','{}',time);
  return id;
}
function contentSnapshot(){
  return JSON.stringify(Object.fromEntries(['documents','document_versions','document_representations','anchors','highlights','threads','messages','model_runs','model_attempts','citations','source_citations','pdf_run_basis','branch_digests','artifacts','writer_sources','reading_progress','representation_progress','search_index'].map(table=>[table,rows(`SELECT * FROM ${table} ORDER BY rowid`)])));
}

describe('Entries discussion deletion',()=>{
  it('deletes the confirmed HTML subtree and its run/search data, preserving shared anchors, highlights, Writer copies, artifacts and sources',async()=>{
    const f=await fixture(),root=await thread(f,{anchorId:f.htmlAnchor}),child=await thread(f,{parentMessageId:root.answer}),grandchild=await thread(f,{parentMessageId:child.answer}),other=await thread(f,{anchorId:f.htmlAnchor}),otherChild=await thread(f,{parentMessageId:other.answer}),time=now();
    await app.inject({method:'PATCH',url:`/api/threads/${root.id}/annotation`,headers,payload:{text:'Keep the copied Writer note.'}});
    const highlightId=randomUUID();db.prepare("INSERT INTO highlights(id,anchor_id,note,created_at,updated_at)VALUES(?,?,'Keep highlight',?,?)").run(highlightId,f.htmlAnchor,time,time);
    const writer=(await app.inject({method:'POST',url:`/api/documents/${f.documentId}/writer`,headers})).json<{thread:{id:string}}>().thread.id;
    for(const source of [{type:'message',id:root.answer},{type:'thread-annotation',id:root.id}])expect((await app.inject({method:'POST',url:`/api/writers/${writer}/sources`,headers,payload:source})).statusCode).toBe(201);
    const writerCopies=rows('SELECT * FROM writer_sources WHERE thread_id=? ORDER BY id',writer);
    const artifactId=randomUUID();db.prepare("INSERT INTO artifacts(id,document_version_id,kind,version,scope_type,scope_id,content_json,source_refs_json,created_at)VALUES(?,?,'compact',1,'thread',?,'\"Saved summary\"',?,?)").run(artifactId,f.versionId,root.id,JSON.stringify([f.htmlAnchor]),time);
    db.prepare("INSERT INTO search_index(kind,entity_id,document_id,title,body,tags,model_id,created_at)VALUES('artifact',?,?,'','Saved summary','','',?)").run(artifactId,f.documentId,time);
    for(const id of [root.id,child.id,grandchild.id,other.id])db.prepare('INSERT INTO branch_digests(thread_id,version,message_count,content,created_at)VALUES(?,1,2,?,?)').run(id,'Cached branch',time);
    const removedRun=run(root.id),grandchildRun=run(grandchild.id),keptRun=run(other.id,'running');
    // A legacy cross-thread message parent must not cascade into an unrelated entry.
    db.prepare('UPDATE messages SET parent_message_id=? WHERE id=?').run(root.answer,other.answer);
    db.prepare('INSERT INTO reading_progress(document_id,last_thread_id,updated_at)VALUES(?,?,?)').run(f.documentId,child.id,time);
    db.prepare('INSERT INTO representation_progress(representation_id,last_thread_id,updated_at)VALUES(?,?,?)').run(f.pdfId,grandchild.id,time);
    const fileHashes=await Promise.all(f.files.map(async path=>hash(await readFile(path))));
    const confirmation=await preview(root.id);expect(confirmation).toMatchObject({threadCount:3,messageCount:6});expect(confirmation.confirmationToken).toMatch(/^[a-f0-9]{64}$/);
    const result=await remove(root.id,confirmation);expect(result.statusCode,result.body).toBe(200);expect(result.json().deletedThreadIds.sort()).toEqual([root.id,child.id,grandchild.id].sort());
    for(const id of [root.id,child.id,grandchild.id]){expect(row('SELECT id FROM threads WHERE id=?',id)).toBeUndefined();expect(rows('SELECT id FROM messages WHERE thread_id=?',id)).toHaveLength(0);expect(rows('SELECT * FROM branch_digests WHERE thread_id=?',id)).toHaveLength(0);}
    for(const id of [removedRun,grandchildRun])for(const table of ['model_attempts','citations','tool_events'])expect(rows(`SELECT id FROM ${table} WHERE model_run_id=?`,id)).toHaveLength(0);
    expect(row('SELECT id FROM model_runs WHERE id=?',removedRun)).toBeUndefined();expect(row('SELECT id FROM model_runs WHERE id=?',grandchildRun)).toBeUndefined();expect(row('SELECT id FROM model_runs WHERE id=?',keptRun)).toBeTruthy();
    for(const id of [other.id,otherChild.id,writer])expect(row('SELECT id FROM threads WHERE id=?',id)).toBeTruthy();
    expect(row<{parent_message_id:string|null}>('SELECT parent_message_id FROM messages WHERE id=?',other.answer)?.parent_message_id).toBeNull();
    expect(rows('SELECT * FROM writer_sources WHERE thread_id=? ORDER BY id',writer)).toEqual(writerCopies);
    expect(row('SELECT id FROM highlights WHERE id=?',highlightId)).toBeTruthy();expect(row('SELECT id FROM anchors WHERE id=?',f.htmlAnchor)).toBeTruthy();expect(row('SELECT id FROM artifacts WHERE id=?',artifactId)).toBeTruthy();
    expect(row('SELECT entity_id FROM search_index WHERE entity_id=?',artifactId)).toBeTruthy();
    for(const id of [...root.messages,...child.messages,...grandchild.messages])expect(rows("SELECT entity_id FROM search_index WHERE kind='answer' AND entity_id=?",id)).toHaveLength(0);
    expect(row('SELECT entity_id FROM search_index WHERE entity_id=?',other.answer)).toBeTruthy();
    expect(row<{last_thread_id:string|null}>('SELECT last_thread_id FROM reading_progress WHERE document_id=?',f.documentId)?.last_thread_id).toBeNull();
    expect(row<{last_thread_id:string|null}>('SELECT last_thread_id FROM representation_progress WHERE representation_id=?',f.pdfId)?.last_thread_id).toBeNull();
    expect(await Promise.all(f.files.map(async path=>hash(await readFile(path))))).toEqual(fileHashes);expect(db.prepare('PRAGMA foreign_key_check').all()).toHaveLength(0);
  });

  it('deletes a nested PDF entry without removing its parent, sibling, source highlight or unrelated HTML view',async()=>{
    const f=await fixture(),root=await thread(f,{anchorId:f.pdfAnchor}),child=await thread(f,{parentMessageId:root.answer}),grandchild=await thread(f,{parentMessageId:child.answer}),sibling=await thread(f,{parentMessageId:root.answer}),html=await thread(f,{anchorId:f.htmlAnchor}),time=now();
    const runId=run(child.id);db.prepare('UPDATE messages SET model_run_id=? WHERE id=?').run(runId,child.answer);
    db.prepare('INSERT INTO source_citations(id,model_run_id,evidence_id,label,selector_json)VALUES(?,?,?,?,?)').run(randomUUID(),runId,'pdf-p22','Source PDF page 22',JSON.stringify(f.selector));
    db.prepare('INSERT INTO pdf_run_basis(model_run_id,representation_id,extraction_revision,evidence_json)VALUES(?,?,0,?)').run(runId,f.pdfId,JSON.stringify([f.selector]));
    const highlightId=randomUUID();db.prepare('INSERT INTO highlights(id,anchor_id,created_at,updated_at)VALUES(?,?,?,?)').run(highlightId,f.pdfAnchor,time,time);
    db.prepare('INSERT INTO representation_progress(representation_id,last_thread_id,updated_at)VALUES(?,?,?)').run(f.pdfId,root.id,time);
    const hashes=await Promise.all(f.files.map(async path=>hash(await readFile(path))));
    const confirmation=await preview(child.id);expect(confirmation).toMatchObject({threadCount:2,messageCount:4});expect((await remove(child.id,confirmation)).statusCode).toBe(200);
    for(const id of [root.id,sibling.id,html.id])expect(row('SELECT id FROM threads WHERE id=?',id)).toBeTruthy();
    for(const id of [child.id,grandchild.id])expect(row('SELECT id FROM threads WHERE id=?',id)).toBeUndefined();
    expect(rows('SELECT * FROM source_citations WHERE model_run_id=?',runId)).toHaveLength(0);expect(rows('SELECT * FROM pdf_run_basis WHERE model_run_id=?',runId)).toHaveLength(0);
    expect(row('SELECT id FROM highlights WHERE id=?',highlightId)).toBeTruthy();expect(row('SELECT id FROM anchors WHERE id=?',f.pdfAnchor)).toBeTruthy();
    expect(row<{last_thread_id:string}>('SELECT last_thread_id FROM representation_progress WHERE representation_id=?',f.pdfId)?.last_thread_id).toBe(root.id);
    expect(await Promise.all(f.files.map(async path=>hash(await readFile(path))))).toEqual(hashes);expect(db.prepare('PRAGMA foreign_key_check').all()).toHaveLength(0);
  });

  it.each(['nested-message','nested-note','new-child','run-result'])('rejects a stale confirmation after %s changes even without a parent timestamp update',async change=>{
    const f=await fixture(),root=await thread(f),child=await thread(f,{parentMessageId:root.answer}),confirmation=await preview(root.id);
    if(change==='nested-message')db.prepare('UPDATE messages SET content=? WHERE id=?').run('Edited without touching thread.updated_at',child.answer);
    if(change==='nested-note')db.prepare('UPDATE threads SET annotation_text=? WHERE id=?').run('Saved without touching updated_at',child.id);
    if(change==='new-child')await thread(f,{parentMessageId:child.answer});
    if(change==='run-result')run(child.id);
    const before=contentSnapshot(),response=await remove(root.id,confirmation);expect(response.statusCode).toBe(409);expect(response.body).toContain('changed after confirmation');expect(contentSnapshot()).toBe(before);
    expect((await remove(root.id,await preview(root.id))).statusCode).toBe(200);
  });

  it('requires authentication, CSRF and a matching current confirmation, and handles missing or repeated deletion safely',async()=>{
    const f=await fixture(),root=await thread(f),other=await thread(f),confirmation=await preview(root.id),before=contentSnapshot();
    expect((await app.inject({url:`/api/threads/${root.id}/deletion`})).statusCode).toBe(401);
    expect((await app.inject({method:'DELETE',url:`/api/threads/${root.id}`,payload:confirmation})).statusCode).toBe(401);
    expect((await app.inject({method:'DELETE',url:`/api/threads/${root.id}`,headers:{cookie:headers.cookie},payload:confirmation})).statusCode).toBe(403);
    expect((await app.inject({method:'DELETE',url:`/api/threads/${root.id}`,headers:{...headers,'x-csrf-token':'wrong'},payload:confirmation})).statusCode).toBe(403);
    expect((await app.inject({method:'DELETE',url:`/api/threads/${root.id}`,headers,payload:{}})).statusCode).toBe(400);
    expect((await remove(root.id,await preview(other.id))).statusCode).toBe(409);
    expect((await app.inject({url:'/api/threads/missing/deletion',headers})).statusCode).toBe(404);expect(contentSnapshot()).toBe(before);
    expect((await remove(root.id,confirmation)).statusCode).toBe(200);expect((await remove(root.id,confirmation)).statusCode).toBe(404);
  });

  it('can delete an empty entry without disturbing the article search record',async()=>{
    const f=await fixture(),created=await app.inject({method:'POST',url:'/api/threads',headers,payload:{documentId:f.documentId,title:'Empty entry'}}),id=created.json<{id:string}>().id;
    const confirmation=await preview(id);expect(confirmation).toMatchObject({threadCount:1,messageCount:0});expect((await remove(id,confirmation)).statusCode).toBe(200);
    expect(row("SELECT entity_id FROM search_index WHERE kind='article' AND entity_id=?",f.versionId)).toBeTruthy();
  });

  it('rolls back all cleanup if a later delete fails',async()=>{
    const f=await fixture(),root=await thread(f),other=await thread(f),time=now();run(root.id);
    db.prepare('UPDATE messages SET parent_message_id=? WHERE id=?').run(root.answer,other.answer);
    db.prepare('INSERT INTO reading_progress(document_id,last_thread_id,updated_at)VALUES(?,?,?)').run(f.documentId,root.id,time);
    const confirmation=await preview(root.id),before=contentSnapshot();
    // A fixture-only trigger injects a deterministic failure after run/search cleanup.
    db.exec("CREATE TEMP TRIGGER deletion_test_failure BEFORE DELETE ON threads BEGIN SELECT RAISE(ABORT,'fixture deletion failed'); END");
    try{const failed=await remove(root.id,confirmation);expect(failed.statusCode).toBe(500);expect(contentSnapshot()).toBe(before);}finally{db.exec('DROP TRIGGER deletion_test_failure');}
    expect((await remove(root.id,confirmation)).statusCode).toBe(200);
  });

  it('rejects cross-article descendants and externally shared AI result references without collateral changes',async()=>{
    const f=await fixture(),root=await thread(f),unrelated=await fixture(),foreign=await thread(unrelated);
    db.prepare('UPDATE threads SET parent_message_id=? WHERE id=?').run(root.answer,foreign.id);
    const before=contentSnapshot(),crossed=await app.inject({url:`/api/threads/${root.id}/deletion`,headers});expect(crossed.statusCode).toBe(409);expect(crossed.body).toContain('cross article boundaries');expect(contentSnapshot()).toBe(before);
    db.prepare('UPDATE threads SET parent_message_id=NULL WHERE id=?').run(foreign.id);
    const runId=run(root.id);db.prepare('UPDATE messages SET model_run_id=? WHERE id=?').run(runId,foreign.answer);
    const sharedBefore=contentSnapshot(),shared=await app.inject({url:`/api/threads/${root.id}/deletion`,headers});expect(shared.statusCode).toBe(409);expect(shared.body).toContain('another discussion');expect(contentSnapshot()).toBe(sharedBefore);
  });

  it('rejects active nested AI requests and Writer application without side effects; unrelated running requests do not block',async()=>{
    const f=await fixture(),root=await thread(f),child=await thread(f,{parentMessageId:root.answer}),other=await thread(f),confirmation=await preview(root.id);
    const active=run(child.id,'running');run(other.id,'running');const before=contentSnapshot();
    const previewBusy=await app.inject({url:`/api/threads/${root.id}/deletion`,headers});expect(previewBusy.statusCode).toBe(409);expect(previewBusy.body).toContain('active AI request');
    expect((await remove(root.id,confirmation)).statusCode).toBe(409);expect(contentSnapshot()).toBe(before);
    db.prepare("UPDATE model_runs SET status='cancelled' WHERE id=?").run(active);db.prepare("UPDATE model_attempts SET status='cancelled' WHERE model_run_id=?").run(active);
    const writer=(await app.inject({method:'POST',url:`/api/documents/${f.documentId}/writer`,headers})).json<{thread:{id:string}}>().thread.id;
    expect((await app.inject({url:`/api/threads/${writer}/deletion`,headers})).statusCode).toBe(400);
    expect((await remove(writer,confirmation)).statusCode).toBe(400);
    const latest=await preview(root.id);expect(beginWriterApply(writer)).toBe(true);
    try{const applyingBefore=contentSnapshot(),blocked=await remove(root.id,latest);expect(blocked.statusCode).toBe(409);expect(blocked.body).toContain('Writer proposal');expect(contentSnapshot()).toBe(applyingBefore);}finally{endWriterApply(writer);}
    const unrelated=await fixture(),unrelatedWriter=(await app.inject({method:'POST',url:`/api/documents/${unrelated.documentId}/writer`,headers})).json<{thread:{id:string}}>().thread.id;
    expect(beginWriterApply(unrelatedWriter)).toBe(true);
    try{expect((await remove(root.id,latest)).statusCode).toBe(200);}finally{endWriterApply(unrelatedWriter);}
    expect(row('SELECT id FROM threads WHERE id=?',other.id)).toBeTruthy();
  });
});
