"use client";

import type { ReactNode } from "react";
import { SiteHeader } from "@/components/chrome/SiteHeader";
import { SiteFooter } from "@/components/chrome/SiteFooter";
import { PrivacyNotice } from "@/components/chrome/PrivacyNotice";
import { MempoolDownDialog, NetworkUnverifiedNotice } from "@/components/MempoolDownDialog";
import { BackendSetup } from "@/components/native/BackendSetup";
import { NativeShell } from "@/components/native/NativeShell";
import { AppLockGate } from "@/components/native/AppLock";
import { TorConnecting } from "@/components/native/TorConnecting";

// Same test as IS_NATIVE (src/lib/platform.ts), spelled out in this module: a local env
// check folds to a constant at build time, so each build drops the other build's frame
// from its bundle (an imported constant is not folded across modules, and the server
// layout would ship every client component it imports).
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";

/** Page frame: the website's header and footer, or the native app shell. */
export function AppShell({ children }: { children: ReactNode }) {
  return (
    <>
      {IS_NATIVE ? (
        <AppLockGate>
          <NativeShell>{children}</NativeShell>
        </AppLockGate>
      ) : (
        <>
          <SiteHeader />
          {/* Phones show the privacy notice in flow; md+ keeps it in the sticky header. */}
          <div className="md:hidden"><PrivacyNotice inFlow /></div>
          <main id="main-content" className="flex-1 flex flex-col">
            {children}
          </main>
          <SiteFooter />
        </>
      )}
      <MempoolDownDialog />
      <NetworkUnverifiedNotice />
      {IS_NATIVE && <TorConnecting />}
      {IS_NATIVE && <BackendSetup />}
    </>
  );
}
