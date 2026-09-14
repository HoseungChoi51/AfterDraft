import { createHmac } from 'node:crypto';
import { config } from '../config.js';
import { db, row, rows } from '../db/index.js';
import { isWriterApplying } from '../models/writer-activity.js';

type Thread = { id:string; document_id:string; kind:string };
type Message = { id:string; thread_id:string };
type Run = { id:string; status:string };
export type DiscussionDeletionPreview = { confirmationToken:string; threadCount:number; messageCount:number };

function conflict(message:string):never { throw Object.assign(new Error(message), {statusCode:409}); }

/** Runs synchronously inside the caller's transaction: no selection/deletion TOCTOU gap. */
function deletionSnapshot(threadId:string) {
  const root=row<Thread>('SELECT id,document_id,kind FROM threads WHERE id=?',threadId);
  if(!root)throw Object.assign(new Error('Discussion entry not found'),{statusCode:404});
  if(root.kind==='writer')throw Object.assign(new Error('Document Writer cannot be deleted from Entries'),{statusCode:400});
  // UNION also terminates safely if old data contains a cyclic thread lineage.
  const threads=rows<Thread>(`WITH RECURSIVE subtree(id) AS (
    SELECT id FROM threads WHERE id=?
    UNION SELECT child.id FROM threads child JOIN messages parent ON parent.id=child.parent_message_id
      JOIN subtree ON subtree.id=parent.thread_id
    ) SELECT t.* FROM threads t JOIN subtree ON subtree.id=t.id ORDER BY t.id`,threadId);
  if(threads.some(thread=>thread.document_id!==root.document_id))conflict('Discussion links cross article boundaries; deletion needs manual follow-up');
  if(threads.some(thread=>thread.kind!=='discussion'))conflict('This discussion contains a protected Writer workspace');
  const writers=rows<{id:string}>("SELECT id FROM threads WHERE document_id=? AND kind='writer'",root.document_id);
  if(writers.some(writer=>isWriterApplying(writer.id)))conflict('A Writer proposal is being applied to this article; try deleting the entry after it finishes');
  const threadIds=JSON.stringify(threads.map(thread=>thread.id));
  const messages=rows<Message>('SELECT * FROM messages WHERE thread_id IN (SELECT value FROM json_each(?)) ORDER BY id',threadIds);
  const messageIds=JSON.stringify(messages.map(message=>message.id));
  const runs=rows<Run>('SELECT * FROM model_runs WHERE thread_id IN (SELECT value FROM json_each(?)) ORDER BY id',threadIds);
  if(runs.some(run=>['queued','running'].includes(run.status)))conflict('This entry or a nested follow-up has an active AI request; wait for it to finish or cancel it first');
  const runIds=JSON.stringify(runs.map(run=>run.id));
  if(row("SELECT id FROM model_attempts WHERE model_run_id IN (SELECT value FROM json_each(?)) AND status='running' LIMIT 1",runIds))conflict('This entry still has an active AI attempt; try again when it finishes');
  if(row('SELECT id FROM writer_proposals WHERE model_run_id IN (SELECT value FROM json_each(?)) LIMIT 1',runIds))conflict('This entry has a protected Writer proposal');
  if(row('SELECT id FROM messages WHERE model_run_id IN (SELECT value FROM json_each(?)) AND thread_id NOT IN (SELECT value FROM json_each(?)) LIMIT 1',runIds,threadIds))conflict('An AI result in this entry is referenced by another discussion');
  const incomingMessages=rows('SELECT id,thread_id,parent_message_id FROM messages WHERE parent_message_id IN (SELECT value FROM json_each(?)) AND thread_id NOT IN (SELECT value FROM json_each(?)) ORDER BY id',messageIds,threadIds);
  const digests=rows('SELECT * FROM branch_digests WHERE thread_id IN (SELECT value FROM json_each(?)) ORDER BY thread_id,version',threadIds);
  const attempts=rows('SELECT * FROM model_attempts WHERE model_run_id IN (SELECT value FROM json_each(?)) ORDER BY id',runIds);
  const citations=rows('SELECT * FROM citations WHERE model_run_id IN (SELECT value FROM json_each(?)) ORDER BY id',runIds);
  const sourceCitations=rows('SELECT * FROM source_citations WHERE model_run_id IN (SELECT value FROM json_each(?)) ORDER BY id',runIds);
  const pdfBasis=rows('SELECT * FROM pdf_run_basis WHERE model_run_id IN (SELECT value FROM json_each(?)) ORDER BY model_run_id',runIds);
  const toolEvents=rows('SELECT * FROM tool_events WHERE model_run_id IN (SELECT value FROM json_each(?)) ORDER BY id',runIds);
  // Hash actual nested content, not only timestamps: message/annotation changes
  // and newly attached follow-ups invalidate the user's earlier confirmation.
  const confirmationToken=createHmac('sha256',config.sessionSecret).update(JSON.stringify({version:1,root:threadId,threads,messages,runs,incomingMessages,digests,attempts,citations,sourceCitations,pdfBasis,toolEvents})).digest('hex');
  return{threadIds,messageIds,runIds,deletedThreadIds:threads.map(thread=>thread.id),confirmationToken,threadCount:threads.length,messageCount:messages.length};
}

export function previewDiscussionDeletion(threadId:string):DiscussionDeletionPreview {
  db.exec('BEGIN');
  try {
    const {confirmationToken,threadCount,messageCount}=deletionSnapshot(threadId);
    db.exec('COMMIT');return{confirmationToken,threadCount,messageCount};
  }catch(error){db.exec('ROLLBACK');throw error;}
}

export function deleteDiscussionEntry(threadId:string,confirmationToken:string) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const snapshot=deletionSnapshot(threadId);
    if(snapshot.confirmationToken!==confirmationToken)conflict('This entry changed after confirmation. Review the updated entry and confirm deletion again');
    // A cross-thread message reply must not invoke SQLite's parent-message
    // ON DELETE CASCADE on a discussion outside the confirmed thread subtree.
    db.prepare('UPDATE messages SET parent_message_id=NULL WHERE parent_message_id IN (SELECT value FROM json_each(?)) AND thread_id NOT IN (SELECT value FROM json_each(?))').run(snapshot.messageIds,snapshot.threadIds);
    db.prepare("DELETE FROM search_index WHERE kind='answer' AND entity_id IN (SELECT value FROM json_each(?))").run(snapshot.messageIds);
    db.prepare('UPDATE reading_progress SET last_thread_id=NULL WHERE last_thread_id IN (SELECT value FROM json_each(?))').run(snapshot.threadIds);
    db.prepare('UPDATE representation_progress SET last_thread_id=NULL WHERE last_thread_id IN (SELECT value FROM json_each(?))').run(snapshot.threadIds);
    // Explicitly remove runs: the thread foreign key otherwise SET NULLs them.
    // Their attempts, web/PDF citations and PDF evidence basis cascade with them.
    db.prepare('DELETE FROM model_runs WHERE id IN (SELECT value FROM json_each(?))').run(snapshot.runIds);
    db.prepare('DELETE FROM threads WHERE id IN (SELECT value FROM json_each(?))').run(snapshot.threadIds);
    // Anchors, highlights, article files, saved artifacts and Writer source
    // snapshots are deliberately retained, including shared/copied references.
    db.exec('COMMIT');
    return{ok:true as const,deletedThreadIds:snapshot.deletedThreadIds,threadCount:snapshot.threadCount,messageCount:snapshot.messageCount};
  }catch(error){db.exec('ROLLBACK');throw error;}
}
