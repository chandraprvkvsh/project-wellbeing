"use client";
import { PageHeader } from "@/components/AppShell";
import { SettingsView } from "@/components/settings/SettingsView";

export default function SettingsPage() {
  return (
    <div className="flex h-full flex-col">
      <PageHeader title="Settings" subtitle="Model, sources, prompts and your data" />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <SettingsView />
      </div>
    </div>
  );
}
