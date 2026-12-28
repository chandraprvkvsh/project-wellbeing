"use client";
import { Check } from "lucide-react";
import { cn } from "@/lib/cn";
import { RESEARCH_STEPS } from "@/lib/research-steps";

/** Calm four-step progress for deep web research: Planning → Searching → Cross-checking → Checking for gaps. */
export function ResearchStepper({ step, detail }: { step: number; detail?: string }) {
  return (
    <div className="mb-3 rounded-xl border border-line bg-surface px-3.5 py-3" role="status" aria-live="polite" aria-label="Research progress" data-testid="research-stepper">
      <ol className="flex items-center gap-1.5">
        {RESEARCH_STEPS.map((label, i) => {
          const done = i < step;
          const active = i === step;
          return (
            <li key={label} className="flex min-w-0 flex-1 items-center gap-1.5" aria-current={active ? "step" : undefined}>
              <span className={cn("grid size-5 shrink-0 place-items-center rounded-full text-[10px] font-semibold", done ? "bg-accent text-accent-ink" : active ? "border-2 border-accent text-accent" : "border border-line-strong text-ink-faint")}>
                {done ? <Check className="size-3" aria-hidden /> : i + 1}
              </span>
              <span className={cn("hidden truncate text-xs sm:block", active ? "font-medium text-ink" : done ? "text-ink-soft" : "text-ink-faint")}>{label}</span>
              {i < RESEARCH_STEPS.length - 1 && <span className={cn("h-px min-w-2 flex-1", done ? "bg-accent" : "bg-line-strong")} aria-hidden />}
            </li>
          );
        })}
      </ol>
      <p className="mt-2 text-xs text-ink-soft">{detail || RESEARCH_STEPS[Math.max(0, step)] + "…"}</p>
    </div>
  );
}
