/** Context-aware starter prompts for the empty chat screen. Pure, so it is unit-tested. */
export interface SuggestState {
  contextFilled: number; // life-context documents with content
  memories: number;
  knowledgeChunks: number;
  messages: number; // user messages ever sent
  webEnabled: boolean;
}
export interface Suggestion {
  id: string;
  text: string;
  /** "prompt" starts a chat; "action" navigates. */
  kind: "prompt" | "action";
  href?: string;
  hint?: string;
}

export function suggestPrompts(s: SuggestState, max = 6): Suggestion[] {
  const out: Suggestion[] = [];
  const prompt = (id: string, text: string, hint?: string) => out.push({ id, text, kind: "prompt", hint });
  if (s.contextFilled === 0) {
    out.push({ id: "build-context", text: "Build your life context", kind: "action", href: "/context/build", hint: "Type or paste — about five minutes, and I’ll know what to focus on" });
    prompt("decision", "Help me think through a difficult decision.");
    if (s.knowledgeChunks > 0) prompt("planning", "How can I plan my week so the important things get done?");
    if (s.knowledgeChunks > 0) prompt("habits", "How do habits actually form, and what does the research say?");
    prompt("meaning", "What makes a meaningful life?");
    if (s.webEnabled) prompt("recent", "What has changed recently in the evidence on sleep and productivity?");
  } else {
    prompt("focus", "What should I focus on this week?");
    prompt("patterns", "What patterns do you notice about me?");
    prompt("thinking", "Based on my context, what should I be thinking about right now?");
    prompt("decision", "Help me think through a difficult decision.");
    if (s.memories > 0) prompt("remember", "What do you remember about me?");
    if (s.knowledgeChunks > 0) prompt("habits", "How do habits actually form, and what does the research say?");
    if (s.webEnabled) prompt("recent", "What has changed recently in the evidence on sleep and productivity?");
  }
  if (s.messages === 0 && s.contextFilled > 0 && s.knowledgeChunks > 0) prompt("planning", "How can I plan my week so the important things get done?");
  return out.slice(0, max);
}

export interface ChecklistItem {
  id: "key" | "context" | "question";
  label: string;
  done: boolean;
  href?: string;
  hint: string;
}

export function gettingStarted(s: { keyConfigured: boolean; contextFilled: number; knowledgeChunks: number; messages: number }): ChecklistItem[] {
  return [
    { id: "key", label: "AI provider configured", done: s.keyConfigured, href: "/settings#general", hint: "Configure a local model or a hosted compatible API" },
    { id: "context", label: "Tell me about yourself", done: s.contextFilled > 0, href: "/context/build", hint: "Type or paste — I’ll turn it into your private life context" },
    { id: "question", label: "Ask your first question", done: s.messages > 0, hint: "Pick a suggestion below or type your own" },
  ];
}
