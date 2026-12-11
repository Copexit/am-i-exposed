import type { SignerDevice } from "@/lib/payjoin/signer";

export type ImportVia = "qr-ur" | "qr-bbqr" | "file" | "usb" | "paste";

export interface DeviceSpec {
  /** Deep-link id, e.g. "coldcard-q" */
  id: string;
  /** Brand name, not translated */
  name: string;
  /** Best first; drives the method tabs */
  importVia: ImportVia[];
  /** i18n keys, numbered export lines */
  steps: string[];
  /** null = ask later */
  signer: SignerDevice | null;
  /** HwDevice.kind in src/lib/hw when USB is offered */
  usbKind?: string;
  /** Menu paths checked on real firmware; false until a tester confirms. Never shown to users while false. */
  verified: boolean;
  /** i18n key: where the device shows the first receive address (phase 2), absent when unknown */
  addressHint?: string;
}

const steps = (id: string, n: number) => Array.from({ length: n }, (_, i) => `connect.device.${id}.step${i + 1}`);

export const DEVICES: readonly DeviceSpec[] = [
  // to verify on real firmware
  { id: "coldcard-q", name: "Coldcard Q", importVia: ["qr-bbqr", "file", "usb"], steps: steps("coldcard-q", 4), signer: "coldcard", usbKind: "coldcard", verified: false, addressHint: "connect.device.coldcard-q.addressHint" },
  // to verify on real firmware
  { id: "coldcard-mk4", name: "Coldcard Mk4", importVia: ["file", "usb"], steps: steps("coldcard-mk4", 4), signer: "coldcard", usbKind: "coldcard", verified: false, addressHint: "connect.device.coldcard-mk4.addressHint" },
  // to verify on real firmware
  { id: "passport", name: "Passport", importVia: ["qr-ur", "file"], steps: steps("passport", 4), signer: "passport", verified: false },
  // to verify on real firmware
  { id: "keystone", name: "Keystone", importVia: ["qr-ur"], steps: steps("keystone", 3), signer: "keystone", verified: false },
  // to verify on real firmware
  { id: "jade", name: "Jade", importVia: ["qr-ur", "paste"], steps: steps("jade", 4), signer: "jade", verified: false },
  // to verify on real firmware
  { id: "seedsigner", name: "SeedSigner", importVia: ["qr-ur"], steps: steps("seedsigner", 3), signer: "seedsigner", verified: false },
  // to verify on real firmware
  { id: "ledger", name: "Ledger", importVia: ["usb", "paste"], steps: steps("ledger", 3), signer: "ledger", usbKind: "ledger", verified: false },
  // to verify on real firmware
  { id: "trezor", name: "Trezor", importVia: ["usb", "paste"], steps: steps("trezor", 2), signer: "trezor", usbKind: "trezor", verified: false },
  // to verify on real firmware
  { id: "bitbox02", name: "BitBox02", importVia: ["usb", "paste"], steps: steps("bitbox02", 2), signer: "bitbox02", usbKind: "bitbox02", verified: false },
  // to verify on real firmware
  { id: "other", name: "Sparrow or another wallet", importVia: ["file", "qr-ur", "paste"], steps: steps("other", 2), signer: "software", verified: false },
  // to verify on real firmware
  { id: "xpub", name: "I have an xpub or descriptor", importVia: ["paste", "qr-ur", "file"], steps: steps("xpub", 1), signer: null, verified: false },
];


export function deviceById(id: string | null | undefined): DeviceSpec | null {
  return DEVICES.find((d) => d.id === id) ?? null;
}
