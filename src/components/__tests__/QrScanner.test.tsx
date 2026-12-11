// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      String(opts?.defaultValue ?? key).replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(opts?.[k])),
  }),
}));

const decoder: { decode: ReturnType<typeof vi.fn<() => Promise<string | null>>>; close: ReturnType<typeof vi.fn>; failed: boolean; maxSide?: number } =
  { decode: vi.fn<() => Promise<string | null>>(), close: vi.fn(), failed: false };
vi.mock("@/lib/input/qr-decode", async (orig) => ({
  ...(await orig<typeof import("@/lib/input/qr-decode")>()),
  createFrameDecoder: vi.fn(async () => decoder),
  decodeImageFile: vi.fn(async () => null),
}));

import { QrScanner, QrScanBody } from "../QrScanner";

const ADDRESS = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";

function fakeStream(facingMode?: string, deviceId = "cam-1", extra: { settings?: Record<string, unknown>; caps?: Record<string, unknown> } = {}) {
  const stop = vi.fn();
  const applyConstraints = vi.fn(async () => undefined);
  const track = {
    stop, label: "", applyConstraints,
    getSettings: () => ({ deviceId, facingMode, ...extra.settings }),
    ...(extra.caps ? { getCapabilities: () => extra.caps } : {}),
  };
  return { stop, applyConstraints, stream: { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream };
}
const HD = { width: { ideal: 1280 }, height: { ideal: 720 }, zoom: true };

function setCamera(getUserMedia: (c: MediaStreamConstraints) => Promise<MediaStream>, secure = true) {
  Object.defineProperty(window, "isSecureContext", { value: secure, configurable: true });
  Object.defineProperty(navigator, "mediaDevices", {
    value: { getUserMedia: vi.fn(getUserMedia), enumerateDevices: vi.fn(async () => [{ kind: "videoinput", deviceId: "cam-1" }]) },
    configurable: true,
  });
  return navigator.mediaDevices.getUserMedia as ReturnType<typeof vi.fn>;
}

beforeEach(() => {
  localStorage.clear();
  delete decoder.maxSide;
  decoder.decode.mockReset().mockResolvedValue(null);
  decoder.close.mockReset();
  decoder.failed = false;
  vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ close: vi.fn() })));
  HTMLMediaElement.prototype.play = vi.fn(async () => undefined);
  Object.defineProperty(HTMLMediaElement.prototype, "readyState", { get: () => 4, configurable: true });
  Object.defineProperty(HTMLVideoElement.prototype, "videoWidth", { get: () => 640, configurable: true });
  Object.defineProperty(HTMLVideoElement.prototype, "videoHeight", { get: () => 480, configurable: true });
});

function setVisibility(state: "hidden" | "visible") {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  fireEvent(document, new Event("visibilitychange"));
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("QrScanner", () => {
  it("without a secure context offers only the photo input and never asks for the camera", () => {
    const gum = setCamera(async () => fakeStream().stream, false);
    const { container } = render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByText(/camera is not available here/)).toBeTruthy();
    expect(container.ownerDocument.querySelector('input[type="file"][accept="image/*"]')).toBeTruthy();
    expect(gum).not.toHaveBeenCalled();
  });

  it("shows the denied message and the photo input when permission is blocked", async () => {
    setCamera(async () => { throw new DOMException("x", "NotAllowedError"); });
    render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
    expect(await screen.findByText(/Camera access was blocked/)).toBeTruthy();
    expect(document.querySelector('input[type="file"]')).toBeTruthy();
  });

  it("shows the no-camera message for NotFoundError", async () => {
    setCamera(async () => { throw new DOMException("x", "NotFoundError"); });
    render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
    expect(await screen.findByText(/No camera found/)).toBeTruthy();
  });

  it("a camera request that never settles offers the photo fallback, and a late stream still starts", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let resolve: (s: MediaStream) => void = () => {};
      const gum = setCamera(() => new Promise<MediaStream>((r) => { resolve = r; }));
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      await waitFor(() => expect(gum).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(9_000);
      expect(screen.queryByText(/camera has not started/)).toBeNull();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(await screen.findByText(/camera has not started/)).toBeTruthy();
      expect(document.querySelector('input[type="file"]')).toBeTruthy();
      // An answer to a slow permission prompt still opens the camera
      resolve(fakeStream("environment", "cam-1", { settings: { width: 1280, height: 720 } }).stream);
      expect(await screen.findByText("1280x720")).toBeTruthy();
      expect(screen.queryByText(/camera has not started/)).toBeNull();
      expect(document.querySelector('input[type="file"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the close button stops the camera tracks and the decoder", async () => {
    const { stop, stream } = fakeStream();
    const gum = setCamera(async () => stream);
    const onClose = vi.fn();
    render(<QrScanner onResult={vi.fn()} onClose={onClose} />);
    await waitFor(() => expect(gum).toHaveBeenCalledWith({ video: { facingMode: "environment", ...HD } }));
    await waitFor(() => expect(decoder.decode).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(stop).toHaveBeenCalled();
    expect(decoder.close).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("Escape stops the tracks and closes", async () => {
    const { stop, stream } = fakeStream();
    setCamera(async () => stream);
    const onClose = vi.fn();
    render(<QrScanner onResult={vi.fn()} onClose={onClose} />);
    await waitFor(() => expect(decoder.decode).toHaveBeenCalled());
    fireEvent.keyDown(document, { key: "Escape" });
    expect(stop).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("a decoded frame goes through the assembler to onResult, then closes", async () => {
    const { stop, stream } = fakeStream();
    setCamera(async () => stream);
    decoder.decode.mockResolvedValue(ADDRESS);
    const onResult = vi.fn();
    const onClose = vi.fn();
    render(<QrScanner onResult={onResult} onClose={onClose} />);
    await waitFor(() => expect(onResult).toHaveBeenCalledWith(ADDRESS));
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalled();
    expect(stop).toHaveBeenCalled();
  });

  it("shows BBQr part progress", async () => {
    setCamera(async () => fakeStream().stream);
    decoder.decode.mockResolvedValue("B$HP0300" + "70736274ff");
    render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
    expect(await screen.findByText("1 of 3 parts")).toBeTruthy();
  });

  it("falls back to photo mode when the decoder cannot load", async () => {
    setCamera(async () => fakeStream().stream);
    decoder.failed = true;
    render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
    expect(await screen.findByText(/QR decoder unavailable/)).toBeTruthy();
    expect(document.querySelector('input[type="file"]')).toBeTruthy();
  });

  it("falls back to photo mode when the decoder fails to load", async () => {
    const { stop, stream } = fakeStream();
    setCamera(async () => stream);
    const { createFrameDecoder } = await import("@/lib/input/qr-decode");
    vi.mocked(createFrameDecoder).mockRejectedValueOnce(new Error("worker blocked"));
    render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
    expect(await screen.findByText(/QR decoder unavailable/)).toBeTruthy();
    expect(stop).toHaveBeenCalled();
    expect(document.querySelector('input[type="file"]')).toBeTruthy();
  });

  it("treats a missing createImageBitmap as decoder unavailable, without asking for the camera", async () => {
    vi.stubGlobal("createImageBitmap", undefined);
    const gum = setCamera(async () => fakeStream().stream);
    render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
    expect(await screen.findByText(/QR decoder unavailable/)).toBeTruthy();
    expect(gum).not.toHaveBeenCalled();
  });

  it("in photo mode a hidden page (system camera app) keeps the modal open", () => {
    setCamera(async () => fakeStream().stream, false);
    const onClose = vi.fn();
    render(<QrScanner onResult={vi.fn()} onClose={onClose} />);
    setVisibility("hidden");
    setVisibility("visible");
    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelector('input[type="file"]')).toBeTruthy();
  });

  it("in camera mode a hidden page stops the tracks without closing, and visible restarts the camera", async () => {
    const { stop, stream } = fakeStream();
    const gum = setCamera(async () => stream);
    const onClose = vi.fn();
    render(<QrScanner onResult={vi.fn()} onClose={onClose} />);
    await waitFor(() => expect(decoder.decode).toHaveBeenCalled());
    setVisibility("hidden");
    expect(stop).toHaveBeenCalled();
    expect(decoder.close).toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    setVisibility("visible");
    await waitFor(() => expect(gum).toHaveBeenCalledTimes(2));
  });

  it("drops on the modal do not bubble to the field", () => {
    setCamera(async () => fakeStream().stream, false);
    const onDrop = vi.fn();
    render(<div onDrop={onDrop}><QrScanner onResult={vi.fn()} onClose={vi.fn()} /></div>);
    fireEvent.drop(screen.getByRole("dialog"));
    expect(onDrop).not.toHaveBeenCalled();
  });

  describe("preview mirroring", () => {
    const video = () => document.querySelector("video") as HTMLVideoElement;
    it("mirrors a user-facing camera and not an environment one (CSS only)", async () => {
      setCamera(async () => fakeStream("user").stream);
      const { unmount } = render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      await waitFor(() => expect(video().className).toContain("-scale-x-100"));
      unmount();
      setCamera(async () => fakeStream("environment").stream);
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      await waitFor(() => expect(decoder.decode).toHaveBeenCalled());
      expect(video().className).not.toContain("-scale-x-100");
    });

    it("re-evaluates when the camera is switched", async () => {
      const gum = setCamera(async (c) => {
        const exact = (c.video as MediaTrackConstraints).deviceId;
        return fakeStream(exact ? "user" : "environment", exact ? "cam-2" : "cam-1").stream;
      });
      (navigator.mediaDevices.enumerateDevices as ReturnType<typeof vi.fn>).mockResolvedValue([
        { kind: "videoinput", deviceId: "cam-1" },
        { kind: "videoinput", deviceId: "cam-2" },
      ]);
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      await waitFor(() => expect(decoder.decode).toHaveBeenCalled());
      expect(video().className).not.toContain("-scale-x-100");
      fireEvent.change(await screen.findByLabelText("Camera"), { target: { value: "cam-2" } });
      await waitFor(() => expect(gum).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(video().className).toContain("-scale-x-100"));
    });
  });

  describe("resolution", () => {
    const select = () => screen.getByLabelText("Resolution") as HTMLSelectElement;
    const optionIds = () => [...select().options].map((o) => o.value);

    it("asks for 720p by default and shows the resolution the camera delivers", async () => {
      const gum = setCamera(async () => fakeStream("environment", "cam-1", { settings: { width: 1280, height: 720 }, caps: { width: { max: 3840 }, height: { max: 2160 } } }).stream);
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      await waitFor(() => expect(gum).toHaveBeenCalledWith({ video: { facingMode: "environment", ...HD } }));
      expect(await screen.findByText("1280x720")).toBeTruthy();
      expect(select().value).toBe("720p");
      await waitFor(() => expect(optionIds()).toEqual(["480p", "720p", "1080p"]));
    });

    it("without getCapabilities a browser keeps all three", async () => {
      setCamera(async () => fakeStream("environment", "cam-1", { settings: { width: 1280, height: 720 } }).stream);
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      expect(await screen.findByText("1280x720")).toBeTruthy();
      expect(optionIds()).toEqual(["480p", "720p", "1080p"]);
    });

    it("without getCapabilities the desktop app (WebKitGTK) offers only 480p and 720p", async () => {
      vi.stubEnv("NEXT_PUBLIC_DESKTOP", "1");
      setCamera(async () => fakeStream("environment", "cam-1", { settings: { width: 1280, height: 720 } }).stream);
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      expect(await screen.findByText("1280x720")).toBeTruthy();
      await waitFor(() => expect(optionIds()).toEqual(["480p", "720p"]));
    });

    it("a remembered 4K asks for 1080p; the list keeps only what the camera supports", async () => {
      localStorage.setItem("ami-qr-resolution", "4k");
      const gum = setCamera(async () => fakeStream("environment", "cam-1", { caps: { width: { max: 1280 }, height: { max: 720 } } }).stream);
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      await waitFor(() => expect(gum).toHaveBeenCalledWith({ video: { facingMode: "environment", width: { ideal: 1920 }, height: { ideal: 1080 }, zoom: true } }));
      await waitFor(() => expect(optionIds()).toEqual(["480p", "720p"]));
      expect(select().value).toBe("720p");
    });

    it("a change is remembered and restarts the stream, keeping the assembled parts", async () => {
      const { stop, stream } = fakeStream("environment", "cam-1", { caps: { width: { max: 1920 }, height: { max: 1080 } } });
      const gum = setCamera(async () => stream);
      decoder.decode.mockResolvedValueOnce("B$HP0300" + "70736274ff");
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      expect(await screen.findByText("1 of 3 parts")).toBeTruthy();
      fireEvent.change(select(), { target: { value: "1080p" } });
      expect(localStorage.getItem("ami-qr-resolution")).toBe("1080p");
      await waitFor(() => expect(gum).toHaveBeenLastCalledWith({ video: { facingMode: "environment", width: { ideal: 1920 }, height: { ideal: 1080 }, zoom: true } }));
      expect(stop).toHaveBeenCalled();
      expect(screen.getByText("1 of 3 parts")).toBeTruthy();
    });

    it("downscales frames to 1280 px for a main-thread decoder", async () => {
      decoder.maxSide = 1280;
      Object.defineProperty(HTMLVideoElement.prototype, "videoWidth", { get: () => 3840, configurable: true });
      Object.defineProperty(HTMLVideoElement.prototype, "videoHeight", { get: () => 2160, configurable: true });
      setCamera(async () => fakeStream().stream);
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      await waitFor(() => expect(decoder.decode).toHaveBeenCalled());
      expect(createImageBitmap).toHaveBeenCalledWith(expect.anything(), { resizeWidth: 1280, resizeHeight: 720, resizeQuality: "high" });
    });

    it("a rejected resize falls back to full frames, and is not tried again", async () => {
      decoder.maxSide = 1280;
      Object.defineProperty(HTMLVideoElement.prototype, "videoWidth", { get: () => 3840, configurable: true });
      Object.defineProperty(HTMLVideoElement.prototype, "videoHeight", { get: () => 2160, configurable: true });
      const cib = vi.fn(async (...args: unknown[]) => {
        if (args.length > 1) throw new DOMException("x", "InvalidStateError");
        return { close: vi.fn() };
      });
      vi.stubGlobal("createImageBitmap", cib);
      setCamera(async () => fakeStream().stream);
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      await waitFor(() => expect(decoder.decode.mock.calls.length).toBeGreaterThanOrEqual(3));
      expect(cib.mock.calls.filter((c) => c.length > 1)).toHaveLength(1);
    });
  });

  describe("camera choice", () => {
    const twoCams = [
      { kind: "videoinput", deviceId: "cam-1", label: "Front camera" },
      { kind: "videoinput", deviceId: "cam-2", label: "" },
    ];

    it("a select with labels (or Camera N) replaces the switch icon and the choice is remembered", async () => {
      const gum = setCamera(async () => fakeStream().stream);
      (navigator.mediaDevices.enumerateDevices as ReturnType<typeof vi.fn>).mockResolvedValue(twoCams);
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      const sel = (await screen.findByLabelText("Camera")) as HTMLSelectElement;
      expect([...sel.options].map((o) => o.text)).toEqual(["Front camera", "Camera 2"]);
      expect(screen.queryByRole("button", { name: "Switch camera" })).toBeNull();
      fireEvent.change(sel, { target: { value: "cam-2" } });
      expect(JSON.parse(localStorage.getItem("ami-qr-camera")!)).toEqual({ id: "cam-2", label: "" });
      await waitFor(() => expect(gum).toHaveBeenLastCalledWith({ video: { deviceId: { exact: "cam-2" }, ...HD } }));
    });

    it("opens the remembered camera, found by label when its id changed", async () => {
      localStorage.setItem("ami-qr-camera", JSON.stringify({ id: "old-id", label: "Front camera" }));
      const gum = setCamera(async () => fakeStream().stream);
      (navigator.mediaDevices.enumerateDevices as ReturnType<typeof vi.fn>).mockResolvedValue(twoCams);
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      await waitFor(() => expect(gum).toHaveBeenCalledWith({ video: { deviceId: { exact: "cam-1" }, ...HD } }));
    });

    it("falls back to the default camera when the remembered one is gone", async () => {
      localStorage.setItem("ami-qr-camera", JSON.stringify({ id: "cam-2", label: "" }));
      const gum = setCamera(async (c) => {
        if ((c.video as MediaTrackConstraints).deviceId) throw new DOMException("x", "NotFoundError");
        return fakeStream().stream;
      });
      (navigator.mediaDevices.enumerateDevices as ReturnType<typeof vi.fn>).mockResolvedValue(twoCams);
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      await waitFor(() => expect(gum).toHaveBeenLastCalledWith({ video: { facingMode: "environment", ...HD } }), { timeout: 3000 });
      await waitFor(() => expect(decoder.decode).toHaveBeenCalled());
      expect(screen.queryByText(/No camera found/)).toBeNull();
      expect(localStorage.getItem("ami-qr-camera")).toBeNull(); // forgotten, not retried next time
    });

    it("falls back to the default camera when the remembered one is busy, and keeps it", async () => {
      localStorage.setItem("ami-qr-camera", JSON.stringify({ id: "cam-2", label: "" }));
      const gum = setCamera(async (c) => {
        if ((c.video as MediaTrackConstraints).deviceId) throw new DOMException("x", "NotReadableError");
        return fakeStream().stream;
      });
      (navigator.mediaDevices.enumerateDevices as ReturnType<typeof vi.fn>).mockResolvedValue(twoCams);
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      await waitFor(() => expect(gum).toHaveBeenLastCalledWith({ video: { facingMode: "environment", ...HD } }), { timeout: 3000 });
      await waitFor(() => expect(decoder.decode).toHaveBeenCalled());
      expect(screen.queryByText(/No camera found/)).toBeNull();
      expect(localStorage.getItem("ami-qr-camera")).not.toBeNull(); // kept: only busy for a moment
    });
  });

  describe("controls", () => {
    it("the mirror toggle overrides the automatic mirror and is remembered", async () => {
      setCamera(async () => fakeStream("environment").stream);
      const { unmount } = render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      await waitFor(() => expect(decoder.decode).toHaveBeenCalled());
      const btn = screen.getByRole("button", { name: "Mirror preview" });
      expect(btn.getAttribute("aria-pressed")).toBe("false");
      fireEvent.click(btn);
      expect(btn.getAttribute("aria-pressed")).toBe("true");
      expect(document.querySelector("video")!.className).toContain("-scale-x-100");
      expect(localStorage.getItem("ami-qr-mirror")).toBe("1");
      unmount();
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      await waitFor(() => expect(document.querySelector("video")!.className).toContain("-scale-x-100"));
    });

    it("zoom slider and torch toggle appear only with the capability and apply constraints", async () => {
      const f = fakeStream("environment", "cam-1", { caps: { zoom: { min: 1, max: 5, step: 0.5 }, torch: true }, settings: { zoom: 1 } });
      setCamera(async () => f.stream);
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      const slider = await screen.findByLabelText("Zoom");
      fireEvent.change(slider, { target: { value: "2.5" } });
      expect(f.applyConstraints).toHaveBeenCalledWith({ advanced: [{ zoom: 2.5 }] });
      fireEvent.click(screen.getByRole("button", { name: "Torch" }));
      expect(f.applyConstraints).toHaveBeenCalledWith({ advanced: [{ torch: true }] });
    });

    it("no zoom or torch without the capability", async () => {
      setCamera(async () => fakeStream().stream);
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      await waitFor(() => expect(decoder.decode).toHaveBeenCalled());
      expect(screen.queryByLabelText("Zoom")).toBeNull();
      expect(screen.queryByRole("button", { name: "Torch" })).toBeNull();
    });
  });

  describe("progress", () => {
    const bbqr8 = (i: number) => `B$HP08${String(i).padStart(2, "0")}` + "70736274ff";

    it("hints before any frame, then shows parts, percent and a read tick", async () => {
      setCamera(async () => fakeStream().stream);
      let gate: (v: string | null) => void = () => {};
      decoder.decode.mockImplementationOnce(() => new Promise((r) => { gate = r; }));
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      expect(await screen.findByText("Point the camera at a QR code")).toBeTruthy();
      await waitFor(() => expect(decoder.decode).toHaveBeenCalled());
      expect(screen.queryByTestId("qr-read")).toBeNull();
      gate(bbqr8(0));
      expect(await screen.findByText("1 of 8 parts")).toBeTruthy();
      expect(screen.getByText("13%")).toBeTruthy();
      expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("13");
      expect(screen.getByTestId("qr-read")).toBeTruthy();
      expect(screen.queryByText("Point the camera at a QR code")).toBeNull();
    });

    it("announces to screen readers about every 25%, not every part", async () => {
      setCamera(async () => fakeStream().stream);
      const frames = [bbqr8(0), bbqr8(1), bbqr8(2)];
      decoder.decode.mockImplementation(async () => frames.shift() ?? null);
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      expect(await screen.findByText("3 of 8 parts")).toBeTruthy();
      const live = document.querySelector("p.sr-only[aria-live]")!;
      expect(live.textContent).toBe("2 of 8 parts, 25%");
    });

    it("UR shows parts of the expected count", async () => {
      const { UREncoder } = await import("@ngraveio/bc-ur");
      const { CryptoPSBT } = await import("@keystonehq/bc-ur-registry");
      const enc = new UREncoder(new CryptoPSBT(Buffer.alloc(300, 7)).toUR(), 60);
      setCamera(async () => fakeStream().stream);
      decoder.decode.mockResolvedValueOnce(enc.nextPart());
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      expect(await screen.findByText(`1 of ${enc.fragmentsLength} parts`)).toBeTruthy();
    });
  });

  describe("camera start", () => {
    it("retries once after a busy camera, then shows the busy message and a retry button", async () => {
      let calls = 0;
      let held = true;
      setCamera(async () => {
        calls++;
        if (held) throw new DOMException("x", "NotReadableError");
        return fakeStream().stream;
      });
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      expect(await screen.findByText("Camera busy: another app may be using it.")).toBeTruthy();
      expect(calls).toBe(2);
      held = false;
      fireEvent.click(screen.getByRole("button", { name: "Try camera again" }));
      await waitFor(() => expect(decoder.decode).toHaveBeenCalled());
      expect(screen.queryByText(/Camera busy/)).toBeNull();
    });

    it("a camera released within the retry delay starts normally", async () => {
      let calls = 0;
      setCamera(async () => { if (++calls === 1) throw new DOMException("x", "AbortError"); return fakeStream().stream; });
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      await waitFor(() => expect(decoder.decode).toHaveBeenCalled());
      expect(calls).toBe(2);
    });

    it("retries without zoom when the browser rejects the PTZ constraint", async () => {
      const gum = setCamera(async (c) => {
        if ((c.video as { zoom?: boolean }).zoom) throw new TypeError("bad constraint");
        return fakeStream().stream;
      });
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      await waitFor(() => expect(decoder.decode).toHaveBeenCalled());
      expect(gum).toHaveBeenLastCalledWith({ video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 } } });
    });

    it("a stream that arrives after unmount or a resolution change is stopped", async () => {
      const pending: ((s: MediaStream) => void)[] = [];
      setCamera(() => new Promise<MediaStream>((r) => pending.push(r)));
      const first = fakeStream();
      const { unmount } = render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      await waitFor(() => expect(pending).toHaveLength(1));
      fireEvent.change(screen.getByLabelText("Resolution"), { target: { value: "480p" } });
      await waitFor(() => expect(pending).toHaveLength(2));
      pending[0]!(first.stream);
      await waitFor(() => expect(first.stop).toHaveBeenCalled());
      const second = fakeStream();
      unmount();
      pending[1]!(second.stream);
      await waitFor(() => expect(second.stop).toHaveBeenCalled());
    });

    it("a page hidden while the camera is still starting restarts it when visible", async () => {
      const pending: ((s: MediaStream) => void)[] = [];
      const gum = setCamera(() => new Promise<MediaStream>((r) => pending.push(r)));
      const f = fakeStream();
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      await waitFor(() => expect(pending).toHaveLength(1));
      setVisibility("hidden");
      pending[0]!(f.stream);
      await waitFor(() => expect(f.stop).toHaveBeenCalled());
      setVisibility("visible");
      await waitFor(() => expect(gum).toHaveBeenCalledTimes(2));
    });

    it("in StrictMode the remembered camera is still opened (no lookup skipped)", async () => {
      const { StrictMode } = await import("react");
      localStorage.setItem("ami-qr-camera", JSON.stringify({ id: "old-id", label: "Back" }));
      const gum = setCamera(async () => fakeStream().stream);
      (navigator.mediaDevices.enumerateDevices as ReturnType<typeof vi.fn>).mockResolvedValue([
        { kind: "videoinput", deviceId: "cam-1", label: "Front" },
        { kind: "videoinput", deviceId: "cam-2", label: "Back" },
      ]);
      render(<StrictMode><QrScanner onResult={vi.fn()} onClose={vi.fn()} /></StrictMode>);
      await waitFor(() => expect(gum).toHaveBeenCalledWith({ video: { deviceId: { exact: "cam-2" }, ...HD } }));
      expect(gum).not.toHaveBeenCalledWith({ video: { facingMode: "environment", ...HD } });
    });
  });

  describe("review fixes", () => {
    it("a camera change resets the mirror override to automatic", async () => {
      localStorage.setItem("ami-qr-mirror", "1");
      setCamera(async (c) => fakeStream("environment", (c.video as MediaTrackConstraints).deviceId ? "cam-2" : "cam-1").stream);
      (navigator.mediaDevices.enumerateDevices as ReturnType<typeof vi.fn>).mockResolvedValue([
        { kind: "videoinput", deviceId: "cam-1", label: "A" },
        { kind: "videoinput", deviceId: "cam-2", label: "B" },
      ]);
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      const btn = await screen.findByRole("button", { name: "Mirror preview" });
      expect(btn.getAttribute("aria-pressed")).toBe("true");
      fireEvent.change(await screen.findByLabelText("Camera"), { target: { value: "cam-2" } });
      expect(btn.getAttribute("aria-pressed")).toBe("false");
      expect(localStorage.getItem("ami-qr-mirror")).toBeNull();
    });

    it("zoom changes are coalesced: one applyConstraints in flight, then the latest value", async () => {
      const f = fakeStream("environment", "cam-1", { caps: { zoom: { min: 1, max: 5, step: 0.5 } } });
      let release: () => void = () => {};
      f.applyConstraints.mockImplementationOnce(() => new Promise<undefined>((r) => { release = () => r(undefined); }));
      setCamera(async () => f.stream);
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      const slider = await screen.findByLabelText("Zoom");
      fireEvent.change(slider, { target: { value: "2" } });
      fireEvent.change(slider, { target: { value: "3" } });
      fireEvent.change(slider, { target: { value: "4" } });
      expect(f.applyConstraints).toHaveBeenCalledTimes(1);
      release();
      await waitFor(() => expect(f.applyConstraints).toHaveBeenCalledTimes(2));
      expect(f.applyConstraints).toHaveBeenLastCalledWith({ advanced: [{ zoom: 4 }] });
    });

    it("Scan again brings the hint back", async () => {
      const { UREncoder } = await import("@ngraveio/bc-ur");
      const { CryptoPSBT } = await import("@keystonehq/bc-ur-registry");
      const bad = new UREncoder(new CryptoPSBT(Buffer.alloc(20, 1)).toUR(), 10_000).nextPart().replace("crypto-psbt", "crypto-bogus");
      setCamera(async () => fakeStream().stream);
      decoder.decode.mockResolvedValueOnce(bad);
      render(<QrScanner onResult={vi.fn()} onClose={vi.fn()} />);
      fireEvent.click(await screen.findByRole("button", { name: "Scan again" }));
      expect(await screen.findByText("Point the camera at a QR code")).toBeTruthy();
    });
  });
});

describe("QrScanBody", () => {
  it("renders inline: no dialog role, no portal", () => {
    setCamera(async () => fakeStream().stream);
    render(<div data-testid="host"><QrScanBody onResult={vi.fn()} onClose={vi.fn()} /></div>);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByTestId("host").querySelector("video")).not.toBeNull();
  });
});

describe("QrScanner focus", () => {
  it("returns focus to the opener on close", async () => {
    setCamera(async () => fakeStream().stream);
    const { rerender } = render(<button>open</button>);
    const opener = screen.getByText("open");
    opener.focus();
    rerender(<><button>open</button><QrScanner onResult={vi.fn()} onClose={vi.fn()} /></>);
    expect(document.activeElement).toBe(screen.getByRole("dialog"));
    rerender(<button>open</button>);
    expect(document.activeElement).toBe(opener);
  });
});
