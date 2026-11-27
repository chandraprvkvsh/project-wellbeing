"use client";
import { Menu as MenuIcon, WifiOff } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { useApp } from "@/components/AppProvider";
import { CommandPalette } from "@/components/CommandPalette";
import { SetupGuide } from "@/components/setup/SetupGuide";
import { Sidebar } from "@/components/Sidebar";
import { Drawer, IconButton } from "@/components/ui";
import { privateStorage } from '@/lib/private-storage';

let lockingView = false;
function hidePrivateView(clear = false) {
  if (clear) { lockingView = true; privateStorage.clear(); }
  document.documentElement.style.visibility = 'hidden';
}

export function AppShell({ children }: { children: ReactNode }) {
  const { sidebarOpen, setSidebarOpen, online } = useApp();
  const pathname = usePathname();
  useEffect(() => setSidebarOpen(false), [pathname, setSidebarOpen]);
  useEffect(() => {
    if (process.env.NEXT_PUBLIC_SECURE_MODE !== '1') return;
    let generation = 0;
    const check = () => {
      const current = ++generation;
      return fetch('/_vault/session', { cache: 'no-store', signal: AbortSignal.timeout(5000) }).then(r => {
      if (r.status === 401) window.location.replace('/_vault/login');
      else if (r.ok && current === generation && !lockingView && !document.hidden) document.documentElement.style.visibility = 'visible';
      else hidePrivateView();
      }).catch(() => { document.documentElement.style.visibility = 'hidden'; });
    };
    const revalidate = () => { hidePrivateView(); void check(); };
    const visibility = () => { if (document.hidden) { ++generation; hidePrivateView(); } else revalidate(); };
    const timer = setInterval(check, 10000);
    const channel = new BroadcastChannel('pw-vault');
    const lockNotice = (data: string) => {
      if (['locking', 'locked', 'session-expired'].includes(data)) hidePrivateView(true);
      if (data === 'locked' || data === 'session-expired') window.location.replace('/_vault/login');
    };
    channel.onmessage = e => lockNotice(e.data);
    const events = new EventSource('/_vault/events');
    events.onmessage = e => lockNotice(e.data);
    events.onerror = () => { hidePrivateView(); if (!lockingView) void check(); };
    window.addEventListener('pageshow', revalidate); window.addEventListener('focus', revalidate);
    document.addEventListener('visibilitychange', visibility);
    revalidate();
    return () => { ++generation; clearInterval(timer); channel.close(); events.close(); window.removeEventListener('pageshow', revalidate); window.removeEventListener('focus', revalidate); document.removeEventListener('visibilitychange', visibility); };
  }, []);
  return (
    <div className="flex h-dvh overflow-hidden">
      <a href="#main" className="sr-only z-[70] rounded-lg bg-accent px-3 py-2 text-sm text-accent-ink focus:not-sr-only focus:fixed focus:left-3 focus:top-3">Skip to content</a>
      <aside className="hidden w-72 shrink-0 border-r border-line bg-surface-2/60 lg:block" aria-label="Sidebar">
        <Sidebar />
      </aside>
      <Drawer open={sidebarOpen} onClose={() => setSidebarOpen(false)} title="Menu" side="left" width="w-[300px] max-w-[85vw]" overlayOnDesktop={false}>
        <Sidebar />
      </Drawer>
      <main id="main" tabIndex={-1} className="relative min-w-0 flex-1 overflow-hidden outline-none">
        {!online && (
          <div role="status" className="absolute inset-x-0 top-0 z-30 flex items-center justify-center gap-2 bg-warn-soft px-3 py-1.5 text-center text-[13px] text-warn">
            <WifiOff className="size-3.5 shrink-0" /> You’re offline. Local Ollama chat still works while the local server is running. Internet research needs a connection.
          </div>
        )}
        {children}
      </main>
      <CommandPalette />
      <SetupGuide />
    </div>
  );
}

/** Consistent top bar (with the mobile menu button) for every page. */
export function PageHeader({ title, subtitle, actions }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode }) {
  const { setSidebarOpen } = useApp();
  return (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b border-line bg-bg/80 px-3 backdrop-blur sm:px-5">
      <IconButton label="Open menu" className="lg:hidden" onClick={() => setSidebarOpen(true)}>
        <MenuIcon className="size-5" />
      </IconButton>
      <div className="min-w-0 flex-1">
        <h1 className="truncate font-serif text-[17px] leading-tight">{title}</h1>
        {subtitle && <p className="truncate text-xs text-ink-faint">{subtitle}</p>}
      </div>
      {actions}
      {process.env.NEXT_PUBLIC_SECURE_MODE === '1' && <button className="rounded-lg border border-line px-3 py-1.5 text-sm" onClick={async () => {
        hidePrivateView(true);
        const channel = new BroadcastChannel('pw-vault'); channel.postMessage('locking'); channel.close();
        try {
          const r = await fetch('/_vault/lock', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', keepalive: true });
          if (!r.ok) alert('Lock was not confirmed. Stop the secure stack before leaving it unattended.');
        } catch { alert('Lock was not confirmed. Stop the secure stack before leaving it unattended.'); }
        finally { location.replace('/_vault/login'); }
      }}>Lock vault</button>}
    </header>
  );
}
