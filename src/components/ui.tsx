"use client";
import { Loader2, X } from "lucide-react";
import { useEffect, useRef, useState, type ButtonHTMLAttributes, type HTMLAttributes, type ReactNode } from "react";
import { cn } from "@/lib/cn";
import { useFocusTrap } from "@/lib/useFocusTrap";

type Variant = "primary" | "secondary" | "ghost" | "danger";
export function Button({ variant = "secondary", size = "md", loading, className, children, disabled, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: "sm" | "md"; loading?: boolean }) {
  return (
    <button
      {...rest}
      disabled={disabled || loading}
      className={cn(
        "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-[10px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
        size === "sm" ? "h-8 px-2.5 text-[13px] [@media(pointer:coarse)]:min-h-10" : "h-9 px-3.5 text-sm [@media(pointer:coarse)]:min-h-11",
        variant === "primary" && "bg-accent font-semibold text-accent-ink shadow-sm hover:opacity-90",
        variant === "secondary" && "border border-line-strong bg-surface text-ink hover:bg-surface-2",
        variant === "ghost" && "text-ink-soft hover:bg-surface-2 hover:text-ink",
        variant === "danger" && "border border-danger/40 bg-danger-soft text-danger hover:bg-danger/15",
        className,
      )}
    >
      {loading && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
      {children}
    </button>
  );
}

export function IconButton({ label, className, children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return (
    <button
      {...rest}
      aria-label={label}
      title={label}
      className={cn("inline-flex size-8 shrink-0 items-center justify-center rounded-lg [@media(pointer:coarse)]:size-11 text-ink-soft transition-colors hover:bg-surface-2 hover:text-ink disabled:opacity-40", className)}
    >
      {children}
    </button>
  );
}

export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={cn("size-4 animate-spin text-ink-faint", className)} aria-label="Loading" />;
}

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={cn("animate-pulse rounded-lg bg-surface-3/70 motion-reduce:animate-none", className)} />;
}

/** A few placeholder rows while a list loads (better than a lone spinner: no layout jump). */
export function SkeletonList({ rows = 4, className }: { rows?: number; className?: string }) {
  return (
    <div role="status" aria-label="Loading" className={cn("space-y-3", className)}>
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="space-y-2 rounded-2xl border border-line bg-surface p-4">
          <Skeleton className="h-4 w-1/3" />
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-4/5" />
        </div>
      ))}
    </div>
  );
}

export function Badge({ tone = "neutral", className, children, title }: { tone?: "neutral" | "local" | "book" | "doc" | "web" | "danger" | "warn" | "accent"; className?: string; children: ReactNode; title?: string }) {
  return (
    <span
      title={title}
      className={cn(
        "inline-flex items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 text-[11px] font-medium leading-4",
        tone === "neutral" && "bg-surface-2 text-ink-soft",
        tone === "local" && "bg-local-soft text-local",
        tone === "accent" && "bg-accent-soft text-accent",
        tone === "book" && "bg-book-soft text-book",
        tone === "doc" && "bg-doc-soft text-doc",
        tone === "web" && "bg-web-soft text-web",
        tone === "danger" && "bg-danger-soft text-danger",
        tone === "warn" && "bg-warn-soft text-warn",
        className,
      )}
    >
      {children}
    </span>
  );
}

export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn("relative h-5 w-9 shrink-0 rounded-full transition-colors disabled:opacity-50", checked ? "bg-accent" : "bg-line-strong")}
    >
      <span className={cn("absolute top-0.5 size-4 rounded-full bg-white shadow transition-all", checked ? "left-[18px]" : "left-0.5")} />
    </button>
  );
}

export function Card({ className, children, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div {...rest} className={cn("rounded-[14px] border border-line bg-surface shadow-sm", className)}>
      {children}
    </div>
  );
}

export function Notice({ tone = "warn", children, className, onClose, ...rest }: Omit<HTMLAttributes<HTMLDivElement>, "role"> & { tone?: "warn" | "danger" | "info"; onClose?: () => void }) {
  return (
    <div {...rest} role={tone === "danger" ? "alert" : "status"} className={cn("flex items-start gap-2 rounded-xl border px-3.5 py-2.5 text-sm", tone === "danger" && "border-danger/50 bg-danger-soft text-danger", tone === "warn" && "border-warn/40 bg-warn-soft text-warn", tone === "info" && "border-line bg-surface-2 text-ink-soft", className)}>
      <div className="min-w-0 flex-1">{children}</div>
      {onClose && (
        <button aria-label="Dismiss" onClick={onClose} className="opacity-70 hover:opacity-100">
          <X className="size-4" />
        </button>
      )}
    </div>
  );
}

export function EmptyState({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="mx-auto flex max-w-sm flex-col items-center gap-2 py-14 text-center">
      <h3 className="font-display text-lg">{title}</h3>
      {children && <p className="text-sm text-ink-soft">{children}</p>}
      {action}
    </div>
  );
}

export function FieldLabel({ children, hint }: { children: ReactNode; hint?: string }) {
  return (
    <div className="mb-1">
      <span className="text-[13px] font-medium text-ink">{children}</span>
      {hint && <span className="ml-2 text-xs text-ink-faint">{hint}</span>}
    </div>
  );
}

export const inputCls = "w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-faint focus:border-accent focus:outline-none";

export function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: Array<{ value: T; label: string }>; onChange: (v: T) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-lg border border-line-strong bg-surface-2 p-0.5">
      {options.map((o) => (
        <button
          key={o.value}
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={cn("rounded-md px-2.5 py-1 text-[13px] transition-colors", value === o.value ? "bg-accent font-medium text-accent-ink shadow-sm" : "text-ink-soft hover:text-ink")}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Modal dialog: Esc + backdrop close, focus moves inside. */
export function Modal({ open, onClose, title, children, wide, footer }: { open: boolean; onClose: () => void; title: string; children: ReactNode; wide?: boolean; footer?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);
  useFocusTrap(ref, open);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-0 backdrop-blur-sm sm:items-center sm:p-4" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} className={cn("flex max-h-[92dvh] w-full flex-col rounded-t-2xl border border-line bg-surface shadow-xl outline-none sm:rounded-2xl", wide ? "sm:max-w-3xl" : "sm:max-w-lg")}>
        <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
          <h2 className="font-display text-lg">{title}</h2>
          <IconButton label="Close" onClick={onClose}>
            <X className="size-4" />
          </IconButton>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer && <div className="flex justify-end gap-2 border-t border-line px-5 py-3">{footer}</div>}
      </div>
    </div>
  );
}

/** Side sheet (right by default). Esc + backdrop close. */
export function Drawer({ open, onClose, title, children, side = "right", width = "sm:w-[420px]", overlayOnDesktop = true }: { open: boolean; onClose: () => void; title: string; children: ReactNode; side?: "left" | "right"; width?: string; overlayOnDesktop?: boolean }) {
  const panelRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);
  useFocusTrap(panelRef, open);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-40">
      <div className={cn("absolute inset-0 bg-black/55", !overlayOnDesktop && "lg:hidden")} onClick={onClose} aria-hidden />
      <aside ref={panelRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} className={cn("absolute top-0 flex h-full w-full flex-col border-line bg-surface pb-[env(safe-area-inset-bottom)] shadow-xl outline-none", side === "right" ? "right-0 border-l" : "left-0 border-r", width)}>
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <h2 className="font-display text-base">{title}</h2>
          <IconButton label="Close" onClick={onClose}>
            <X className="size-4" />
          </IconButton>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
      </aside>
    </div>
  );
}

/** Small popover menu anchored to a trigger. */
export function Menu({ trigger, items, align = "right" }: { trigger: ReactNode; items: Array<{ label: string; onClick: () => void; danger?: boolean; icon?: ReactNode } | "sep">; align?: "left" | "right" }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return (
    <div ref={ref} className="relative">
      <div onClick={() => setOpen((o) => !o)}>{trigger}</div>
      {open && (
        <div role="menu" className={cn("absolute z-30 mt-1 min-w-40 rounded-xl border border-line bg-surface p-1 shadow-lg", align === "right" ? "right-0" : "left-0")}>
          {items.map((it, i) =>
            it === "sep" ? (
              <div key={i} className="my-1 border-t border-line" />
            ) : (
              <button
                key={it.label}
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  it.onClick();
                }}
                className={cn("flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] hover:bg-surface-2", it.danger ? "text-danger" : "text-ink")}
              >
                {it.icon}
                {it.label}
              </button>
            ),
          )}
        </div>
      )}
    </div>
  );
}

/** A bar. With `label` it is a real progressbar for assistive tech; without one it is decorative (the adjacent text carries the value). */
export function Progress({ value, className, label }: { value: number; className?: string; label?: string }) {
  const v = Math.max(0, Math.min(1, value));
  return (
    <div
      className={cn("h-1.5 w-full overflow-hidden rounded-full bg-surface-3", className)}
      {...(label ? { role: "progressbar", "aria-label": label, "aria-valuenow": Math.round(v * 100), "aria-valuemin": 0, "aria-valuemax": 100 } : { "aria-hidden": true })}
    >
      <div className="h-full rounded-full bg-accent" style={{ width: `${v * 100}%` }} />
    </div>
  );
}
