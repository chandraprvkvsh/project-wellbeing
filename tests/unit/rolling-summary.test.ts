import { beforeEach, expect, it, vi } from 'vitest';
const f = vi.hoisted(() => ({ generateText: vi.fn(), query: vi.fn(), queryOne: vi.fn(), loadMessages: vi.fn() }));
vi.mock('@/server/ai', () => ({ ai: () => ({ generateText: f.generateText }), resolveUtilityModel: () => ({ model: 'fictional-model', reasoningEffort: 'none' }) }));
vi.mock('@/server/db', () => ({ query: f.query, queryOne: f.queryOne }));
vi.mock('@/server/conversation-memory/messages', async original => ({ ...await original<typeof import('@/server/conversation-memory/messages')>(), loadMessages: f.loadMessages }));
import { buildConversationWindow } from '@/server/conversation-memory/window';
beforeEach(() => { vi.clearAllMocks(); f.queryOne.mockResolvedValue(null); f.generateText.mockResolvedValue({ text: 'Fictional summary preserving older facts' }); });
it('summarizes every older message in bounded chunks without silently dropping long-message tails', async () => {
  const messages = Array.from({ length: 20 }, (_, i) => ({ id: String(i), seq: i + 1, role: i % 2 ? 'assistant' : 'user', content: 'x'.repeat(5000) + `END_MARKER_${i}`, important: false, created_at: new Date() }));
  f.loadMessages.mockResolvedValue(messages);
  const window = await buildConversationWindow('fictional-conversation', { maxRecentMessages: 2, tokenBudget: 4000 });
  expect(window.recent).toHaveLength(2);
  const inputs = f.generateText.mock.calls.map(([r]) => r.input).join('\n');
  for (let i = 0; i < 18; i++) expect(inputs).toContain(`END_MARKER_${i}`);
  expect(f.generateText.mock.calls.length).toBeGreaterThan(1);
  for (const [r] of f.generateText.mock.calls) expect(r.input.length).toBeLessThan(36000);
  expect(f.query).toHaveBeenCalled();
});
