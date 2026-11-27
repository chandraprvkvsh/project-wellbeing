import { afterAll, beforeEach, expect, it } from 'vitest';
import { resetEnvCache } from '@/server/config';
import { setAIProvider } from '@/server/ai';
import type { AIProvider } from '@/server/ai/provider';
import { closePool, queryOne, query } from '@/server/db';
import { segmentNarrative, dedupeItems, extractContextFromNarrative } from '@/server/context/extraction';
import { extractMemoryCandidates } from '@/server/memory/extract';
import { updateSettings } from '@/server/settings';
import { insertConversation, insertMessage, resetPersonalData } from '../helpers/reset';

beforeEach(async () => {
  process.env.EMBEDDINGS_ENABLED = 'false'; process.env.AI_PROVIDER = 'remote'; resetEnvCache();
  await resetPersonalData(); await updateSettings({ memoryEnabled: true, autoSaveMemory: true });
});
afterAll(async () => { await resetPersonalData(); setAIProvider(undefined); await closePool(); });

it('does not drop an unpunctuated story tail or split Unicode surrogate pairs', () => {
  const text = Array.from({length: 3000}, (_, i) => `detail${i} 😀`).join(' ');
  const chunks = segmentNarrative(text);
  for (let i = 0; i < 3000; i++) expect(chunks.some(c => c.includes(`detail${i} `))).toBe(true);
  expect(chunks.every(c => c.isWellFormed())).toBe(true);
});
it('does not merge facts with different numbers or discard extra explanatory detail', async () => {
  const item = (statement: string) => ({ category: 'career' as const, statement, kind: 'FACT' as const, confidence: .9, permanence: 'long_term' as const, excerpt: null, uncertainty: null });
  const a = 'User works with the platform team on migration project Atlas for 14 months.';
  const b = a.replace('14', '9');
  expect(await dedupeItems([item(a), item(b)])).toHaveLength(2);
  const extra = a + ' Rollback depends on a separate database snapshot.';
  expect((await dedupeItems([item(a), item(extra)])).some(i => i.statement.includes('snapshot'))).toBe(true);
});
it('submits the complete long chat story and retains more than five detailed memories', async () => {
  const story = 'Fictional background detail. '.repeat(450) + 'FINAL_DECISION: Tuesday evenings only because Wednesday is reserved for family.';
  let seen = '';
  const facts = ['Lisbon city', 'Atlas project', 'Tuesday walks', 'Friday library', 'Kite painting', 'Fern gardening', 'Lime cooking', 'Moon astronomy'];
  setAIProvider({ name: 'fake', generateJSON: async (req: any) => {
    if (req.schemaName === 'memory_reconcile') return { data: { results: [] }, usage: {}, model: 'fake' };
    seen += String(req.input);
    return { data: { is_correction: false, memories: facts.map((f, i) => ({ type: 'semantic', kind: 'FACT', domain: 'identity', content: `User values ${f} for reason ${i}. The specific arrangement matters to future planning.`, confidence: .95, importance: .8, permanence: 'long_term', expires_in_days: null, occurred_at: null, sensitivity: 'none', replaces_hint: null })) }, usage: {}, model: 'fake' };
  }} as AIProvider);
  const conversationId = await insertConversation(); const userMessageId = await insertMessage(conversationId, 'user', story);
  const result = await extractMemoryCandidates({ conversationId, userMessageId, userMessage: story });
  expect(seen).toContain('FINAL_DECISION');
  expect(result.saved).toHaveLength(8);
});
it('retains a detailed verbatim supporting excerpt through interview extraction', async () => {
  const excerpt = 'My project has a concrete reason and a constraint. '.repeat(12) + 'TAIL_REASON';
  setAIProvider({ name: 'fake', generateJSON: async () => ({ data: { items: [{ category: 'career', statement: 'User has a detailed project constraint.', kind: 'FACT', confidence: .95, permanence: 'long_term', excerpt, uncertainty: null }] }, model: 'fake', usage: {} }) } as unknown as AIProvider);
  const result = await extractContextFromNarrative(excerpt);
  expect(result.candidates[0].sourceExcerpt).toContain('TAIL_REASON');
  const original = await queryOne<{ content: string }>('SELECT content FROM context_narratives WHERE batch_id=$1', [result.batchId]);
  expect(original?.content).toBe(excerpt);
  const { buildExportZip } = await import('@/server/data/export');
  const { importExportZip } = await import('@/server/data/import');
  const { zip } = await buildExportZip();
  expect(await zip.file('context/narratives.json')!.async('string')).toContain('TAIL_REASON');
  await query('DELETE FROM context_narratives WHERE batch_id=$1', [result.batchId]);
  await importExportZip(await zip.generateAsync({ type: 'nodebuffer' }));
  expect((await queryOne<{content: string}>('SELECT content FROM context_narratives WHERE batch_id=$1', [result.batchId]))?.content).toBe(excerpt);
});
it('starts streamed extraction immediately and preserves a completed original independently of candidates', async () => {
  const { NextRequest } = await import('next/server');
  const { POST } = await import('@/app/api/context/interview/route');
  const { GET: list } = await import('@/app/api/context/narratives/route');
  let finish!: (v: any) => void;
  setAIProvider({ name: 'fake', generateJSON: () => new Promise(resolve => { finish = resolve; }) } as unknown as AIProvider);
  const res = await POST(new NextRequest('http://localhost/api/context/interview', {method:'POST',headers:{'content-type':'application/json',accept:'text/event-stream'},body:JSON.stringify({text:'Fictional story preserved even when it contains no extractable statements.'})}),{params:Promise.resolve({})});
  expect(res.headers.get('content-type')).toContain('text/event-stream');
  const reader=res.body!.getReader(),decoder=new TextDecoder();
  expect(decoder.decode((await reader.read()).value)).toContain('Reading your story');
  for(let i=0;i<100 && !finish;i++) await new Promise(r=>setTimeout(r,5));
  finish({data:{items:[]},model:'fake',usage:{}});
  let remaining='';for(;;){const c=await reader.read();if(c.done)break;remaining+=decoder.decode(c.value);}
  expect(remaining).toContain('"type":"done"');
  const listed=await list(new NextRequest('http://localhost/api/context/narratives'),{params:Promise.resolve({})});
  expect((await listed.json()).stories).toHaveLength(1);
});
it('retrieves a late detail from an earlier user message even if importance marking did not run', async () => {
  const { retrieveConversations } = await import('@/server/conversation-memory/retrieve');
  const { fuseEvidence } = await import('@/server/orchestrator/evidence');
  const conversationId=await insertConversation('Fictional archive');
  await insertMessage(conversationId,'user','General earlier background. '.repeat(400)+' The Lantern cupboard key is in an orange envelope held by Lena until 17:30.');
  await insertMessage(conversationId,'assistant','Invented assistant advice about a purple envelope.');
  const hits=await retrieveConversations({query:'Lantern cupboard key orange envelope Lena'});
  expect(hits.some(h=>h.content.includes('17:30'))).toBe(true);
  expect(hits.some(h=>h.content.includes('purple'))).toBe(false);
  const fused=fuseEvidence({personal:[],memories:[],conversations:hits,knowledge:[],web:[]},{maxTokens:2000,maxCharsPerItem:400},{query:'Lantern cupboard key orange envelope Lena'});
  expect(fused.items.some(h=>h.content.includes('17:30'))).toBe(true);
});
it('selects the relevant tail of an unpunctuated source instead of its opening', async () => {
 const { compressPassage }=await import('@/server/orchestrator/evidence');
 const source='ordinary background '.repeat(1000)+' Lantern cupboard key orange envelope Lena return 17:30';
 const passage=compressPassage(source,400,new Set(['lantern','cupboard','lena']));
 expect(passage).toContain('17:30');expect(passage.length).toBeLessThanOrEqual(400);
});
it('reports extraction failure distinctly from a valid empty memory result', async () => {
 setAIProvider({name:'fake',generateJSON:async()=>{throw new Error('fixture structured output failure');}} as unknown as AIProvider);
 const conversationId=await insertConversation(),userMessage='My current work arrangement includes a long-term schedule.';
 const userMessageId=await insertMessage(conversationId,'user',userMessage);
 expect(await extractMemoryCandidates({conversationId,userMessageId,userMessage})).toMatchObject({failed:true,saved:[],candidates:[]});
});
