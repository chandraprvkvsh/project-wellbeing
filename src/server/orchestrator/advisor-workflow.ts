import { env } from '@/server/config';
import { abortable } from '@/server/util/abort';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';

interface ResearchCapabilities {
  required: boolean;
  signal: AbortSignal;
  timeoutMs?: number;
  minimize: (signal: AbortSignal) => Promise<string | null>;
  research: (publicQuestion: string, signal: AbortSignal) => Promise<{ ok: boolean; output: string }>;
  validate: () => boolean;
}

/** A bounded LangGraph workflow. No filesystem, shell, subagents, remote tracing or checkpoint store. */
export async function runAdvisorResearch(c: ResearchCapabilities): Promise<{ failed: boolean; output: string }> {
  c.signal.throwIfAborted();
  if (!c.required) return { failed: false, output: '' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Research deadline')), c.timeoutMs ?? env().LOCAL_RESEARCH_TIMEOUT_MS + 30000);
  const signal = AbortSignal.any([c.signal, controller.signal]);
  const State = Annotation.Root({
    question: Annotation<string | null>,
    output: Annotation<string>,
    failed: Annotation<boolean>,
  });
  const graph = new StateGraph(State)
    .addNode('minimize', async () => {
      signal.throwIfAborted();
      const question = await abortable(c.minimize(signal), signal);
      signal.throwIfAborted();
      return { question, failed: !question };
    })
    .addNode('research', async state => {
      signal.throwIfAborted();
      const result = await abortable(c.research(state.question!, signal), signal);
      signal.throwIfAborted();
      return { output: result.ok ? result.output : '', failed: !result.ok };
    })
    .addNode('verify', () => {
      signal.throwIfAborted();
      return c.validate() ? {} : { failed: true, output: '' };
    })
    .addEdge(START, 'minimize')
    .addConditionalEdges('minimize', s => s.failed ? END : 'research')
    .addConditionalEdges('research', s => s.failed ? END : 'verify')
    .addEdge('verify', END)
    .compile();
  try {
  const result = await graph.invoke({ question: null, output: '', failed: false }, {
    signal, recursionLimit: 5, callbacks: [],
  });
  return { failed: result.failed, output: result.failed ? '' : result.output };
  } catch {
    c.signal.throwIfAborted();
    return { failed: true, output: '' };
  } finally { clearTimeout(timer); controller.abort(); }
}
