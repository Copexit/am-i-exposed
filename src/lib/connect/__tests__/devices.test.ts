import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEVICES, deviceById } from "../devices";
import { SIGNER_DEVICES } from "@/lib/payjoin/signer";

const en: Record<string, string> = JSON.parse(readFileSync(join(process.cwd(), "public/locales/en/common.json"), "utf8"));
const byId = (id: string) => DEVICES.find((d) => d.id === id)!;

describe("DEVICES", () => {
  it("ids are unique and in the spec's grid order", () => {
    expect(DEVICES.map((d) => d.id)).toEqual(["coldcard-q", "coldcard-mk4", "passport", "keystone", "jade", "seedsigner", "ledger", "trezor", "bitbox02", "other", "xpub"]);
  });

  it("every step and hint key exists in English", () => {
    for (const d of DEVICES) {
      expect(d.steps.length).toBeGreaterThanOrEqual(1);
      expect(d.steps.length).toBeLessThanOrEqual(5);
      for (const k of [...d.steps, ...(d.addressHint ? [d.addressHint] : [])]) expect(en, k).toHaveProperty([k]);
    }
    expect(byId("xpub").steps).toHaveLength(1);
  });

  it("every signer is a SignerDevice", () => {
    for (const d of DEVICES) expect(d.signer === null || (SIGNER_DEVICES as readonly string[]).includes(d.signer)).toBe(true);
    expect(byId("xpub").signer).toBeNull();
    expect(byId("other").signer).toBe("software");
  });

  it("USB only where the spec offers it", () => {
    const usb = DEVICES.filter((d) => d.importVia.includes("usb"));
    expect(usb.map((d) => d.id)).toEqual(["coldcard-q", "coldcard-mk4", "ledger", "trezor", "bitbox02"]);
    expect(usb.map((d) => d.usbKind)).toEqual(["coldcard", "coldcard", "ledger", "trezor", "bitbox02"]);
    expect(byId("jade").usbKind).toBeUndefined();
    expect(DEVICES.filter((d) => d.usbKind).length).toBe(usb.length);
  });

  it("importVia order", () => {
    expect(byId("coldcard-q").importVia).toEqual(["qr-bbqr", "file", "usb"]);
    expect(byId("passport").importVia).toEqual(["qr-ur", "file"]);
    expect(byId("ledger").importVia).toEqual(["usb", "paste"]);
    expect(byId("other").importVia).toEqual(["file", "qr-ur", "paste"]);
    expect(byId("xpub").importVia).toEqual(["paste", "qr-ur", "file"]);
  });

  it("nothing is verified yet", () => {
    expect(DEVICES.every((d) => d.verified === false)).toBe(true);
  });

  it("deviceById", () => {
    expect(deviceById("nope")).toBeNull();
    expect(deviceById(null)).toBeNull();
    expect(deviceById("jade")?.name).toBe("Jade");
  });
});
