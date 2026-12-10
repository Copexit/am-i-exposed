// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string, opts?: Record<string, unknown>) => String(opts?.defaultValue ?? key) }),
}));
const scanQrNative = vi.fn(() => new Promise<never>(() => {}));
let releaseCamera: () => void = () => {};
const cancelQrNative = vi.fn(() => new Promise<void>((r) => { releaseCamera = r; }));
vi.mock("@/lib/platform", () => ({ scanQrNative, cancelQrNative }));
vi.mock("@/lib/input/qr-decode", async (orig) => ({
  ...(await orig<typeof import("@/lib/input/qr-decode")>()),
  createFrameDecoder: vi.fn(async () => ({ decode: async () => null, close: () => {}, failed: false })),
}));

afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("QrScanner in the Android app", () => {
  it("the native overlay offers the in-app camera, which opens the webview scanner", async () => {
    vi.resetModules();
    vi.stubEnv("NEXT_PUBLIC_DESKTOP", "1");
    vi.stubEnv("NEXT_PUBLIC_NATIVE_TARGET", "mobile");
    vi.stubGlobal("createImageBitmap", vi.fn());
    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
    const track = { stop: vi.fn(), label: "", getSettings: () => ({}) };
    const getUserMedia = vi.fn(async () => ({ getTracks: () => [track], getVideoTracks: () => [track] }));
    Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia, enumerateDevices: async () => [] }, configurable: true });
    HTMLMediaElement.prototype.play = vi.fn(async () => undefined);

    const { QrScanner } = await import("../QrScanner");
    render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
    expect(scanQrNative).toHaveBeenCalled();
    expect(getUserMedia).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Use in-app camera (animated QR)" }));
    await waitFor(() => expect(cancelQrNative).toHaveBeenCalled());
    expect(document.activeElement).toBe(screen.getByRole("dialog")); // focus moves to the webview dialog
    // The webview camera waits until the native scanner has released it
    await new Promise((r) => setTimeout(r, 50));
    expect(getUserMedia).not.toHaveBeenCalled();
    releaseCamera();
    await waitFor(() => expect(getUserMedia).toHaveBeenCalled());
    expect(screen.getByLabelText("Resolution")).toBeTruthy();
  });
});
