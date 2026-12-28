"use client";
import Link from "next/link";
import { useEffect } from "react";

/** Route-level error boundary: say what happened, what is safe, and what to do — never a blank screen. */
export default function Error({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error("[ui]", error.message, error.digest ?? "");
  }, [error]);
  return (
    <div className="grid h-full place-items-center p-6 text-center" role="alert">
      <div className="max-w-md">
        <h2 className="font-display text-2xl">Something went wrong on this page</h2>
        <p className="mt-2 text-sm text-ink-soft">{error.message && !/^an error occurred in the server components/i.test(error.message) ? error.message : "An unexpected error occurred."}</p>
        <ul className="mx-auto mt-4 max-w-sm space-y-1 text-left text-sm text-ink-soft">
          <li>✓ Your conversations, memories and documents are safe — they live in the database, not on this page.</li>
          <li>Unsaved text stays only in page memory in secure mode and may be lost when this page reloads.</li>
        </ul>
        <div className="mt-5 flex flex-wrap justify-center gap-2">
          <button onClick={reset} className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-accent-ink">Try again</button>
          <Link href="/" className="rounded-lg border border-line-strong bg-surface px-4 py-2 text-sm font-medium hover:bg-surface-2">Back to chat</Link>
        </div>
        {error.digest && <p className="mt-4 text-[11px] text-ink-faint">Reference: {error.digest}</p>}
      </div>
    </div>
  );
}
