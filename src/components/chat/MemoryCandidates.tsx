"use client";
import { Brain, Check, Pencil, X } from "lucide-react";
import { useState } from "react";
import { useApp } from "@/components/AppProvider";
import { Badge, Button, inputCls } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { pct } from "@/lib/format";
import type { MemoryDTO } from "@/shared/types";

/** “Remember this?” — ambiguous or sensitive memories are never saved without the user's say-so. */
export function MemoryCandidates({ candidates }: { candidates: MemoryDTO[] }) {
  return (
    <div className="space-y-2">
      {candidates.map((c) => (
        <Candidate key={c.id} memory={c} />
      ))}
    </div>
  );
}

function Candidate({ memory }: { memory: MemoryDTO }) {
  const { toast, undoable, refreshStatus } = useApp();
  const [state, setState] = useState<"pending" | "saved" | "dismissed">(memory.status === "active" ? "saved" : memory.status === "rejected" ? "dismissed" : "pending");
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(memory.content);
  const [busy, setBusy] = useState(false);

  const confirm = async () => {
    setBusy(true);
    try {
      if (text.trim() !== memory.content) await api.patch(`/api/memories/${memory.id}`, { content: text.trim() });
      await api.post(`/api/memories/${memory.id}/confirm`);
      setState("saved");
      void refreshStatus();
      setEditing(false);
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setBusy(false);
    }
  };
  const reject = () => {
    // hide now, tell the server only after the undo window closes
    setState("dismissed");
    undoable({
      message: "Okay — I won’t remember that.",
      onUndo: () => setState("pending"),
      run: async () => {
        await api.post(`/api/memories/${memory.id}/reject`);
        await refreshStatus();
      },
      onError: (e) => {
        setState("pending");
        toast(errorMessage(e), "error");
      },
    });
  };

  if (state === "dismissed") return null;
  return (
    <div className="rounded-xl border border-local/30 bg-local-soft/50 p-3">
      <div className="flex items-center gap-2 text-xs font-medium text-local">
        <Brain className="size-3.5" /> {state === "saved" ? "Remembered" : "Remember this?"}
        <Badge tone="local">{memory.kind.toLowerCase().replace("_", " ")}</Badge>
        <span className="text-ink-faint">{pct(memory.confidence)} sure</span>
      </div>
      {editing ? (
        <textarea aria-label="Edit memory" className={`${inputCls} mt-2`} rows={2} value={text} onChange={(e) => setText(e.target.value)} />
      ) : (
        <p className="mt-1.5 text-sm">{text}</p>
      )}
      {state === "pending" && (
        <div className="mt-2 flex gap-1.5">
          <Button size="sm" variant="primary" onClick={confirm} loading={busy}><Check className="size-3.5" /> {editing ? "Save" : "Yes, remember"}</Button>
          {!editing && <Button size="sm" onClick={() => setEditing(true)}><Pencil className="size-3.5" /> Edit</Button>}
          <Button size="sm" variant="ghost" onClick={reject} disabled={busy}><X className="size-3.5" /> No</Button>
        </div>
      )}
    </div>
  );
}
