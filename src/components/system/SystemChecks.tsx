"use client";
import { AlertTriangle, CheckCircle2, CircleDashed, Loader2, XCircle } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useApp } from "@/components/AppProvider";
import { Button } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import type { SystemStatusDTO, TestOpenAIResponse } from "@/shared/api";

type Tone = "ok" | "warn" | "bad" | "idle";

function Row({ tone, title, children, action }: { tone: Tone; title: string; children?: ReactNode; action?: ReactNode }) {
  const Icon = tone === "ok" ? CheckCircle2 : tone === "bad" ? XCircle : tone === "warn" ? AlertTriangle : CircleDashed;
  return (
    <li className="flex items-start gap-3 py-3">
      <Icon className={cn("mt-0.5 size-5 shrink-0", tone === "ok" && "text-local", tone === "bad" && "text-danger", tone === "warn" && "text-warn", tone === "idle" && "text-ink-faint")} aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium">
          {title} <span className="sr-only">{tone === "ok" ? "— OK" : tone === "bad" ? "— needs attention" : tone === "warn" ? "— warning" : ""}</span>
        </div>
        {children && <div className="mt-0.5 text-sm text-ink-soft">{children}</div>}
      </div>
      {action}
    </li>
  );
}

/** Plain-language health of everything the app depends on — shared by the setup guide and Settings. */
export function SystemChecks({ status }: { status: SystemStatusDTO | null }) {
  const { refreshStatus } = useApp();
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<TestOpenAIResponse | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  const test = async () => {
    setTesting(true);
    setTestError(null);
    try {
      setResult(await api.post<TestOpenAIResponse>("/api/system/test-openai"));
    } catch (e) {
      setResult(null);
      setTestError(errorMessage(e));
    } finally {
      setTesting(false);
      refreshStatus();
    }
  };

  if (!status) {
    return (
      <div role="status" aria-label="Checking your setup" className="space-y-3 py-2">
        {[0, 1, 2].map((i) => <div key={i} className="h-10 animate-pulse rounded-lg bg-surface-3/70 motion-reduce:animate-none" />)}
      </div>
    );
  }
  const keyTone: Tone = !status.openai.configured ? "bad" : result ? (result.ok ? "ok" : "bad") : "idle";
  return (
    <ul className="divide-y divide-line" aria-label="System checks">
      <Row
        tone={keyTone}
        title={status.openai.configured ? "AI provider configured" : "AI provider not configured"}
        action={status.openai.configured ? <Button size="sm" onClick={test} loading={testing}>{result ? "Test again" : "Test connection"}</Button> : undefined}
      >
        {!status.openai.configured && <>Open <a className="underline" href="/settings#ai">Settings → AI</a> to review configuration. Set a model and the selected provider settings for this deployment. Hosted inference sends messages and selected context to that provider.</>}
        {status.openai.configured && !result && !testError && <>Models: <b>{status.openai.model}</b>{status.openai.utilityModel !== status.openai.model && <> (+ {status.openai.utilityModel} for quick tasks)</>}. Nothing is sent to the provider until you press “Test connection”, which makes one tiny real call.</>}
        {result && <span className={result.ok ? "text-local" : "text-danger"}>{result.message}</span>}
        {testError && <span className="text-danger">{testError}</span>}
      </Row>
      <Row tone={status.db.ok && status.db.pgvector ? "ok" : "bad"} title="Private database">
        {status.db.ok ? <>PostgreSQL is running. Standard storage is not encrypted by this app; the optional secure stack encrypts storage while locked. Embeddings and RAG depend on your configuration.</> : <>Can’t reach the database. Run <code>docker compose ps</code> to see whether the database service is healthy.</>}
      </Row>
      <Row tone={status.disk.freeGb === null ? "idle" : status.disk.warn ? "warn" : "ok"} title={status.disk.freeGb === null ? "Disk space" : `${status.disk.freeGb} GB free on disk`}>
        {status.disk.warn ? <>That’s getting low. Saved chats, context and backups grow over time. Free some space before adding more data.</> : status.disk.freeGb === null ? "Couldn’t read free space." : "Plenty of room for saved application data."}
      </Row>
      <Row tone="ok" title="Text input">
        Use your system speech-to-text in any text field. This app does not record or transcribe audio.
      </Row>
    </ul>
  );
}

export function SystemSpinner() {
  return <Loader2 className="size-4 animate-spin text-ink-faint" aria-label="Loading" />;
}
