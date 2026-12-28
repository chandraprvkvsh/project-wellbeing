import Link from "next/link";

export default function NotFound() {
  return (
    <div className="grid h-full place-items-center p-6 text-center">
      <div className="max-w-sm">
        <h2 className="font-display text-2xl">Nothing here</h2>
        <p className="mt-2 text-sm text-ink-soft">That page doesn’t exist — or the conversation was deleted.</p>
        <div className="mt-4 flex flex-wrap justify-center gap-2">
          <Link href="/" className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-accent-ink">Back to chat</Link>
          <Link href="/settings" className="rounded-lg border border-line-strong bg-surface px-4 py-2 text-sm font-medium hover:bg-surface-2">Settings</Link>
        </div>
      </div>
    </div>
  );
}
