import { afterAll, beforeEach, expect, it } from 'vitest';
import { setAIProvider } from '@/server/ai';
import type { AIProvider } from '@/server/ai/provider';
import { resetEnvCache } from '@/server/config';
import { closePool, query, queryOne } from '@/server/db';
import { updateConversationSummaries } from '@/server/conversation-memory/summaries';
import { buildConversationWindow } from '@/server/conversation-memory/window';
import { insertConversation, insertMessage, resetPersonalData } from '../helpers/reset';

beforeEach(async () => { process.env.AI_PROVIDER = 'remote'; process.env.EMBEDDINGS_ENABLED = 'false'; resetEnvCache(); await resetPersonalData(); });
afterAll(async () => { setAIProvider(undefined); await closePool(); });
it('retains full long-message tails and reloads the saved summary after a simulated week and pool restart', async () => {
  const id = await insertConversation('Resume fixture');
  for (let i = 0; i < 20; i++) {
    await insertMessage(id, 'user', 'Detailed original context. '.repeat(180) + `TAIL_DECISION_${i}: Tuesday at 19:00 because Wednesday is family time.`);
    await insertMessage(id, 'assistant', `Suggestion ${i}; user has not accepted this as a commitment.`);
  }
  const inputs: string[] = [];
  setAIProvider({ name: 'fake', generateJSON: async (r: any) => {
    inputs.push(String(r.input));
    if (r.schemaName === 'conversation_summary') return { data: { summary: 'Confirmed user decision: Tuesday19:00; Wednesday is family time. Assistant suggestions are unaccepted.', topics: [] }, usage: {}, model: 'fixture' };
    return { data: { messages: [], important: [], ids: [] }, usage: {}, model: 'fixture' };
  }} as unknown as AIProvider);
  await updateConversationSummaries(id);
  for (let i = 0; i < 20; i++) expect(inputs.join('\n')).toContain(`TAIL_DECISION_${i}`);
  expect(inputs.every(x => x.length < 50000)).toBe(true);
  await query("UPDATE messages SET created_at=now()-interval '7 days' WHERE conversation_id=$1", [id]);
  await query("UPDATE conversation_summaries SET created_at=now()-interval '7 days' WHERE conversation_id=$1", [id]);
  await closePool();
  const window = await buildConversationWindow(id, { tokenBudget: 100000, maxRecentMessages: 100 });
  expect(window.summary).toContain('Wednesday is family time');
  expect((await queryOne<{ n: string }>('SELECT count(*) AS n FROM messages WHERE conversation_id=$1', [id]))?.n).toBe('40');
  expect(window.recent.at(-2)?.content).toContain('TAIL_DECISION_19');
});
