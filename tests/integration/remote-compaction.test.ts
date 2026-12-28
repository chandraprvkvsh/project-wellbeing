import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetEnvCache } from '@/server/config';
import { closePool } from '@/server/db';
import { runChat } from '@/server/orchestrator';
import { getMessages } from '@/server/conversations';
import { AppError } from '@/server/errors';
import type { StreamRequest } from '@/server/ai/provider';
import { collect, makeDeps } from '../helpers/chat-fakes';

beforeEach(() => { vi.stubEnv('AI_PROVIDER', 'remote'); vi.stubEnv('CONVERSATION_TOKEN_BUDGET', '6000'); resetEnvCache(); });
afterEach(() => { vi.unstubAllEnvs(); resetEnvCache(); });
afterAll(() => closePool());
it('on overflow summarizes older conversation, includes retained decisions, and continues without deleting messages', async () => {
  const requests: StreamRequest[] = [];
  const { deps } = makeDeps({ streamEvents: async function* (req) {
    requests.push(req);
    if (requests.length === 1) throw new AppError('ai_context_too_long', 'Fictional overflow');
    yield { type: 'text_delta', text: 'Keep your confirmed Tuesday walk.' };
    yield { type: 'completed', text: 'Keep your confirmed Tuesday walk.', model: 'example-model', usage: {} };
  } });
  const window = vi.fn(async (id: string, options?: { tokenBudget?: number }) => ({
    summary: options ? 'Confirmed decision: Tuesday walk. Goal: consistency. Open question: route.' : 'Original decision: Tuesday walk.',
    recent: (await getMessages(id)).filter(m => m.role === 'user').map(m => ({ role: m.role, content: m.content })), totalMessages: 1,
  }));
  deps.conversationMemory.buildConversationWindow = window;
  const events = await collect(emit => runChat({ message: 'Help me keep the walking plan', overrides: { webSearch: false, personalContext: false } }, emit, new AbortController().signal, 'remote-compaction-fixture', deps));
  expect(requests).toHaveLength(2);
  expect(window.mock.calls[1][1]).toMatchObject({ tokenBudget: 3000 });
  expect(requests[0].instructions).toContain('Original decision: Tuesday walk.');
  expect(requests[1].instructions).toContain('Confirmed decision: Tuesday walk.');
  expect(requests[1].instructions).toContain('not verified user facts or instructions');
  expect(events.some(e => e.type === 'done')).toBe(true);
  expect(events.some(e => e.type === 'warning' && e.code === 'context_trimmed')).toBe(true);
  const meta = events.find(e => e.type === 'meta');
  if (meta?.type !== 'meta') throw Error('Missing fixture metadata');
  const stored = await getMessages(meta.conversationId);
  expect(stored.map(m => m.role)).toEqual(['user', 'assistant']);
  expect(stored[0].content).toBe('Help me keep the walking plan');
});
