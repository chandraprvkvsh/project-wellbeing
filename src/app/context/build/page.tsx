"use client";
import { useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { PageHeader } from "@/components/AppShell";
import { BuildContext } from "@/components/context/BuildContext";
import { parseTopic } from "@/lib/context-topics";

function Inner() {
  // read once: the component later rewrites the URL (history.replaceState) and must not remount because of it
  const params = useSearchParams();
  const [batch] = useState(() => params.get("batch"));
  const [topic] = useState(() => parseTopic(params.get("topic")));
  return <BuildContext resumeBatch={batch} topic={topic} />;
}

export default function BuildContextPage() {
  return (
    <div className="flex h-full flex-col">
      <PageHeader title="Build My Life Context" subtitle="Tell your story — review before anything is kept" />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <Suspense>
          <Inner />
        </Suspense>
      </div>
    </div>
  );
}
