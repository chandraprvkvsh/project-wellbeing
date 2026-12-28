"use client";
import { Pencil } from "lucide-react";
import { useEffect, useRef, useState } from "react";

/** Conversation title that renames inline (click or press Enter on it). */
export function EditableTitle({ title, canEdit, onRename }: { title: string; canEdit: boolean; onRename: (t: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState(title);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => setVal(title), [title]);
  useEffect(() => {
    if (editing) ref.current?.select();
  }, [editing]);
  const commit = () => {
    setEditing(false);
    const t = val.trim();
    if (t && t !== title) onRename(t);
    else setVal(title);
  };
  if (!canEdit) return <>{title}</>;
  if (editing) {
    return (
      <input
        ref={ref}
        aria-label="Conversation title"
        value={val}
        maxLength={120}
        onChange={(e) => setVal(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
          if (e.key === "Escape") {
            setVal(title);
            setEditing(false);
          }
        }}
        className="h-7 w-full max-w-md rounded-md border border-accent bg-surface px-2 font-display text-[17px] focus:outline-none"
      />
    );
  }
  return (
    <button onClick={() => setEditing(true)} aria-label={`Rename conversation: ${title}`} title="Rename conversation" className="group/title -mx-1 inline-flex max-w-full items-center gap-1.5 rounded-md px-1 text-left hover:bg-surface-2">
      <span className="truncate">{title}</span>
      <Pencil className="size-3 shrink-0 text-ink-faint opacity-0 transition-opacity group-hover/title:opacity-100 group-focus-visible/title:opacity-100" aria-hidden />
    </button>
  );
}
