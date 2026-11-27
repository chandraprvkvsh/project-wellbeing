"use client";
import { Suspense } from "react";
import { PageHeader } from "@/components/AppShell";
import { MemoriesView } from "@/components/memories/MemoriesView";

export default function MemoriesPage() {
  return (
    <div className="flex h-full flex-col">
      <PageHeader title="Memories" subtitle="What I remember — yours to edit" />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <Suspense>
          <MemoriesView />
        </Suspense>
      </div>
    </div>
  );
}
