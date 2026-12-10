"use client";

import { useId, useMemo, useState, type JSX, type ReactNode } from "react";
import { Trans, useTranslation } from "react-i18next";
import { Info } from "lucide-react";
import { CopyButton } from "@/components/ui/CopyButton";
import { useNetwork } from "@/context/NetworkContext";
import { describeImport } from "@/lib/connect/confirm";
import { deviceById } from "@/lib/connect/devices";
import type { ConnectState } from "@/lib/connect/state";
import { NETWORK_CONFIG, type BitcoinNetwork } from "@/lib/bitcoin/networks";
import type { ScriptType } from "@/lib/bitcoin/descriptor";
import { isFingerprint, parsePath } from "@/lib/wallet/psbt-builder";
import { signerSupport } from "@/lib/payjoin/signer";
import { deviceName } from "./DeviceGrid";

export interface ConfirmStepProps {
  /** Step 3 state: parsed is set */
  state: ConnectState;
  appNetwork: BitcoinNetwork;
  /** fingerprint null = skipped (watch only) */
  onConfirm: (fingerprint: string | null, accountPath: string | null) => void;
  onBack: () => void;
}

/** "m/84h/0h/0h" or "84'/0'/0'" -> "m/84'/0'/0'" */
function normalizePath(p: string): string {
  const rest = p.trim().replace(/^m/, "").replace(/^\//, "").replace(/[hH]/g, "'");
  return rest ? `m/${rest}` : "m";
}

const button = "inline-flex items-center justify-center gap-2 min-h-[44px] rounded-lg px-4 text-sm font-medium transition-colors cursor-pointer focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none";
const textButton = "min-h-[44px] text-left text-sm text-bitcoin hover:underline underline-offset-4 cursor-pointer focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none rounded";
const field = "w-full rounded-lg border border-card-border bg-surface-inset px-3 py-2 font-mono text-[13px] text-foreground focus-visible:border-bitcoin/50 focus-visible:outline-none aria-[invalid=true]:border-severity-high/60";

function Row({ label, labelFor, children }: { label: string; labelFor?: string; children: ReactNode }) {
  return (
    <div className="py-3 grid gap-1 sm:grid-cols-[150px_1fr] sm:gap-3 sm:items-baseline">
      {labelFor ? <label htmlFor={labelFor} className="text-[13px] text-muted">{label}</label> : <span className="text-[13px] text-muted">{label}</span>}
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/** Step 3: what was imported, so the user can check it against the device. */
export function ConfirmStep({ state, appNetwork, onConfirm, onBack }: ConfirmStepProps): JSX.Element | null {
  const { t } = useTranslation();
  const { setNetwork, networkPinned } = useNetwork();
  const fpId = useId();
  const pathId = useId();
  const { parsed } = state;
  const info = useMemo(() => (parsed ? describeImport(parsed, appNetwork) : null), [parsed, appNetwork]);
  // Back from step 4 keeps what was typed
  const [fp, setFp] = useState(state.fingerprint ?? "");
  const [path, setPath] = useState(state.accountPath ?? info?.accountPath ?? "");
  if (!parsed || !info) return null;

  const spec = deviceById(state.deviceId);
  // No origin: the path is a guess (or unknown) and must be editable
  const depth = parsed.hdKey.depth;
  // Editable when guessed, unknown, or the origin does not fit the key depth (as useKeyOrigin decides)
  const pathEditable = !parsed.origin || parsePath(info.accountPath ?? "")?.length !== depth;
  const pathValid = !pathEditable || parsePath(normalizePath(path))?.length === depth;
  const pathInvalidShown = pathEditable && path.trim() !== "" && !pathValid;
  const confirmedPath = pathEditable ? (pathValid ? normalizePath(path) : null) : info.accountPath;
  // Unknown path and no origin: the key may sit below the account, so index 0 may not be the device's first address
  const deepKey = !parsed.origin && info.accountPath === null;
  const skip = () => onConfirm(null, confirmedPath);
  const skipButton = (
    <button type="button" onClick={skip} className={textButton}>
      {t("connect.confirm.skip", { defaultValue: "Skip: watch only. Create transaction will ask for it later." })}
    </button>
  );
  const fpOk = info.fingerprint !== null || isFingerprint(fp);

  const typeLabel: Record<ScriptType, string> = {
    p2wpkh: t("connect.confirm.type.p2wpkh", { defaultValue: "Native SegWit (bc1q...)" }),
    p2tr: t("connect.confirm.type.p2tr", { defaultValue: "Taproot (bc1p...)" }),
    "p2sh-p2wpkh": t("connect.confirm.type.p2sh-p2wpkh", { defaultValue: "Nested SegWit (3...)" }),
    p2pkh: t("connect.confirm.type.p2pkh", { defaultValue: "Legacy (1...)" }),
  };
  const switchTargets: BitcoinNetwork[] = info.keyNetwork === "mainnet" ? ["mainnet"] : ["testnet4", "signet"];
  const support = spec?.signer ? signerSupport(spec.signer) : "ok";
  const name = spec ? deviceName(spec, t) : "";

  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-card-border bg-surface-2 px-4 divide-y divide-hairline">
        <Row label={t("connect.confirm.walletType", { defaultValue: "Wallet type" })}>
          <span className="text-sm text-foreground">{typeLabel[info.scriptType]}</span>
        </Row>

        <Row label={t("connect.confirm.network", { defaultValue: "Network" })}>
          {info.networkMismatch ? (
            <div className="space-y-2">
              <p role="alert" className="text-sm text-severity-high">
                {networkPinned
                  ? t("connect.confirm.pinned", { network: NETWORK_CONFIG[appNetwork].label, defaultValue: "This backend serves only {{network}}, so this key cannot be watched here." })
                  : info.keyNetwork === "mainnet"
                  ? t("connect.confirm.mismatchMainnet", { defaultValue: "This key is for mainnet. Switch to mainnet to watch it." })
                  : t("connect.confirm.mismatchTestnet", { defaultValue: "This key is for testnet. Switch to testnet4 or signet to watch it." })}
              </p>
              {!networkPinned && (
                <div className="flex flex-wrap gap-2">
                  {switchTargets.map((n) => (
                    <button key={n} type="button" onClick={() => setNetwork(n)} className={`${button} bg-surface-inset text-foreground border border-hairline hover:bg-surface-2`}>
                      {t("connect.confirm.switchTo", { network: NETWORK_CONFIG[n].label, defaultValue: "Switch to {{network}}" })}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <span className="text-sm text-foreground">{NETWORK_CONFIG[appNetwork].label}</span>
          )}
        </Row>

        <Row label={t("connect.confirm.path", { defaultValue: "Derivation path" })} labelFor={pathEditable ? pathId : undefined}>
          {pathEditable ? (
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <input
                  id={pathId}
                  value={path}
                  onChange={(e) => setPath(e.target.value)}
                  aria-invalid={pathInvalidShown}
                  aria-describedby={pathInvalidShown ? `${pathId}-err` : undefined}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoComplete="off"
                  className={field}
                />
                {!parsed.origin && info.accountPath !== null && <span className="shrink-0 text-[13px] text-muted">{t("connect.confirm.guessed", { defaultValue: "guessed" })}</span>}
              </div>
              {pathInvalidShown && (
                <p id={`${pathId}-err`} className="text-[13px] text-severity-high">
                  {t("connect.confirm.pathInvalid", { n: depth, defaultValue: "This path does not fit the key: it needs {{n}} levels." })}
                </p>
              )}
              {info.fingerprint !== null && !pathValid && !info.networkMismatch && skipButton}
            </div>
          ) : (
            <code className="font-mono text-[13px] text-foreground">{info.accountPath}</code>
          )}
        </Row>

        <Row label={t("connect.confirm.fingerprint", { defaultValue: "Master fingerprint" })} labelFor={info.fingerprint ? undefined : fpId}>
          {info.fingerprint ? (
            <span className="inline-flex items-center gap-2">
              <code className="font-mono text-[13px] text-foreground">{info.fingerprint}</code>
              <CopyButton text={info.fingerprint} variant="inline" iconSize={14} label={t("connect.confirm.copyFingerprint", { defaultValue: "Copy fingerprint" })} />
            </span>
          ) : (
            <div className="space-y-1">
              <input
                id={fpId}
                value={fp}
                onChange={(e) => setFp(e.target.value)}
                maxLength={8}
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                aria-describedby={`${fpId}-help`}
                className={field}
              />
              <p id={`${fpId}-help`} className="text-[13px] text-muted">
                {t("connect.confirm.fingerprintHelp", { defaultValue: "Needed to sign. Shown on the device as XFP or fingerprint." })}
              </p>
              {!info.networkMismatch && skipButton}
            </div>
          )}
        </Row>

        <div className="py-3 space-y-1">
          <span className="text-[13px] text-muted">{t("connect.confirm.firstAddress", { defaultValue: "First receive address" })}</span>
          <div className="flex items-start gap-2">
            <code className="min-w-0 break-all font-mono text-[13px] text-foreground">{info.firstAddress}</code>
            <CopyButton text={info.firstAddress} variant="inline" iconSize={14} label={t("wallet.copyAddress", { defaultValue: "Copy address" })} />
          </div>
          {deepKey ? (
            <p className="text-[13px] text-severity-medium">
              {t("connect.confirm.deepKey", { defaultValue: "The account path is unknown, so the device may show a different first address." })}
            </p>
          ) : (
            <>
              <p className="text-sm text-foreground">{t("connect.confirm.sameAddress", { defaultValue: "Does the device show the same address?" })}</p>
              {spec?.addressHint && (
                <p className="text-[13px] text-muted">
                  <Trans i18nKey={spec.addressHint} components={{ mono: <code className="font-mono text-[12px]" /> }} />
                </p>
              )}
            </>
          )}
        </div>
      </div>

      {support === "blocked" && (
        <p className="flex items-start gap-2 text-[13px] text-severity-low">
          <Info size={16} aria-hidden="true" className="mt-0.5 shrink-0" />
          {t("connect.confirm.signerBlocked", { device: name, defaultValue: "{{device}} cannot sign a Payjoin. Normal payments work." })}
        </p>
      )}
      {support === "unverified" && (
        <p className="text-[13px] text-faint">
          {t("connect.confirm.signerUnverified", { device: name, defaultValue: "Payjoin signing on {{device}} is untested." })}
        </p>
      )}

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between">
        <button type="button" onClick={onBack} className={textButton}>
          {t("connect.confirm.goBack", { defaultValue: "Different address: go back" })}
        </button>
        {!info.networkMismatch && (
          <button
            type="button"
            disabled={!fpOk || !pathValid}
            onClick={() => onConfirm(info.fingerprint ?? fp.trim().toLowerCase(), confirmedPath)}
            className={`${button} bg-bitcoin text-black hover:bg-bitcoin/90 disabled:opacity-50 disabled:cursor-not-allowed`}
          >
            {t("connect.confirm.continue", { defaultValue: "Yes, continue" })}
          </button>
        )}
      </div>
    </div>
  );
}
