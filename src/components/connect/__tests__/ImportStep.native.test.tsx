// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string, opts?: Record<string, unknown>) => String(opts?.defaultValue ?? key) }),
  Trans: ({ i18nKey }: { i18nKey: string }) => <>{i18nKey}</>,
}));
const scanQrNative = vi.fn(async () => "cancelled" as const);
vi.mock("@/lib/platform", async (orig) => ({
  ...(await orig<typeof import("@/lib/platform")>()),
  scanQrNative,
  cancelQrNative: vi.fn(async () => {}),
}));

vi.mock("@/lib/hw", async (orig) => ({ ...(await orig<typeof import("@/lib/hw")>()), hwList: vi.fn(async () => []) }));

afterEach(() => { cleanup(); vi.unstubAllEnvs(); });

describe("ImportStep USB tab in the desktop app", () => {
  it("a USB-first device opens on the USB tab, without the web line", async () => {
    vi.resetModules();
    vi.stubEnv("NEXT_PUBLIC_DESKTOP", "1");
    const { ImportStep } = await import("../ImportStep");
    const { deviceById } = await import("@/lib/connect/devices");
    render(<ImportStep spec={deviceById("ledger")!} method="usb" error={null} onMethod={vi.fn()} onImported={vi.fn()} onFileError={vi.fn()} />);
    const usb = screen.getByRole("radio", { name: "USB" });
    expect(usb.getAttribute("aria-checked")).toBe("true");
    expect(usb.getAttribute("aria-disabled")).toBeNull();
    expect(screen.queryByText("USB needs the desktop app.")).toBeNull();
    expect(await screen.findByText("No device found. Connect it and unlock it.")).toBeTruthy();
  });
});

describe("ImportStep QR tab in the Android app", () => {
  it("a cancelled native scan removes the overlay and offers Scan again", async () => {
    vi.resetModules();
    vi.stubEnv("NEXT_PUBLIC_DESKTOP", "1");
    vi.stubEnv("NEXT_PUBLIC_NATIVE_TARGET", "mobile");
    const { ImportStep } = await import("../ImportStep");
    const { deviceById } = await import("@/lib/connect/devices");
    const onMethod = vi.fn();
    render(<ImportStep spec={deviceById("passport")!} method="qr-ur" error={null} onMethod={onMethod} onImported={vi.fn()} onFileError={vi.fn()} />);
    expect(scanQrNative).toHaveBeenCalledTimes(1);
    const again = await screen.findByRole("button", { name: "Scan again" });
    expect(document.getElementById("qr-native-overlay")).toBeNull();
    fireEvent.click(again);
    // The scanner mounts again and starts a new native scan
    await waitFor(() => expect(scanQrNative).toHaveBeenCalledTimes(2));
    expect(onMethod).toHaveBeenCalledWith("qr-ur");
  });
});
