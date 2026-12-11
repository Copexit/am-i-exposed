"use client";

import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { DEVICES, type DeviceSpec, type ImportVia } from "@/lib/connect/devices";

/** Brand names stay as they are; the two generic tiles are translated. */
export function deviceName(spec: DeviceSpec, t: TFunction): string {
  if (spec.id === "other") return t("connect.device.other.name", { defaultValue: "Sparrow or another wallet" });
  if (spec.id === "xpub") return t("connect.device.xpub.name", { defaultValue: "I have an xpub or descriptor" });
  return spec.name;
}

/** "QR, file, USB": one word per method, QR once, first letter capitalized. */
function methodsLine(via: ImportVia[], t: TFunction): string {
  const words = [...new Set(via.map((v) => {
    switch (v) {
      case "qr-ur":
      case "qr-bbqr": return t("connect.via.qr", { defaultValue: "QR" });
      case "file": return t("connect.via.file", { defaultValue: "file" });
      case "usb": return t("connect.via.usb", { defaultValue: "USB" });
      case "paste": return t("connect.via.paste", { defaultValue: "paste" });
    }
  }))].join(", ");
  return words.charAt(0).toLocaleUpperCase() + words.slice(1);
}

export function DeviceGrid({ onPick }: { onPick: (id: string) => void }) {
  const { t } = useTranslation();
  return (
    <div className="space-y-3">
      <ul className="grid grid-cols-2 sm:grid-cols-3 gap-2">
        {DEVICES.map((d) => {
          const wide = d.id === "other" || d.id === "xpub";
          return (
            <li key={d.id} className={wide ? "col-span-2 sm:col-span-3" : ""}>
              <button
                type="button"
                data-testid={`connect-device-${d.id}`}
                onClick={() => onPick(d.id)}
                className={`w-full h-full min-h-[44px] rounded-lg border border-hairline bg-surface-inset px-3 py-2.5 text-left transition-colors cursor-pointer hover:border-hairline-strong hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none ${wide ? "flex items-center justify-between gap-3" : "flex flex-col gap-0.5"}`}
              >
                <span className="text-[15px] font-medium text-foreground">{deviceName(d, t)}</span>
                <span className="text-[13px] text-muted">{methodsLine(d.importVia, t)}</span>
              </button>
            </li>
          );
        })}
      </ul>
      <p className="text-[13px] text-faint">{t("connect.multisigFooter", { defaultValue: "Multisig is not supported yet." })}</p>
    </div>
  );
}
