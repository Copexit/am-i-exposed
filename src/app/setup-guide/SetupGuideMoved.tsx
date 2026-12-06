"use client";

import Link from "next/link";
import { useTranslation } from "react-i18next";
import { PageShell } from "@/components/PageShell";

/** Shown only if the redirect script does not run (JavaScript off). */
export function SetupGuideMoved() {
  const { t } = useTranslation();
  return (
    <PageShell>
      <p className="text-muted">
        <Link href="/install/" className="text-bitcoin hover:underline underline-offset-4">
          {t("installPage.moved", { defaultValue: "The setup guide is now part of the Install page." })}
        </Link>
      </p>
    </PageShell>
  );
}
