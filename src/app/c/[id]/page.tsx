import { ChatView } from "@/components/chat/ChatView";

export default async function ConversationPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // `key` remounts the view (and resets its state) when navigating between conversations
  return <ChatView key={id} conversationId={id} />;
}
