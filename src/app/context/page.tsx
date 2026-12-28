"use client";
import { useSearchParams } from "next/navigation";
import { Suspense } from "react";
import { PageHeader } from "@/components/AppShell";
import { ContextOverview } from "@/components/context/ContextOverview";
import { CONTEXT_DOC_SLUGS, type ContextDocSlug } from "@/shared/types";

function Inner() {
  const doc = useSearchParams().get("doc");
  const slug = CONTEXT_DOC_SLUGS.includes(doc as ContextDocSlug) ? (doc as ContextDocSlug) : null;
  return <ContextOverview initialDoc={slug} />;
}

export default function ContextPage() {
  return (
    <div className="flex h-full flex-col">
      <PageHeader title="Life Context" subtitle="Who you are, in your words — versioned and editable" />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <Suspense>
          <Inner />
        </Suspense>
      </div>
    </div>
  );
}
