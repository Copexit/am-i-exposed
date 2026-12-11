"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { motion } from "motion/react";
import { Camera, Check, FlipHorizontal, Flashlight, RefreshCw, X, ZoomIn } from "lucide-react";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import { QrAssembler, type AssemblerState } from "@/lib/input/qr-assembler";
import { hasFinePointerOnly, shouldMirrorPreview } from "@/lib/input/camera-mirror";
import { createFrameDecoder, decodeImageFile, fitWithin } from "@/lib/input/qr-decode";
import {
  RESOLUTIONS, forgetCamera, loadCamera, loadMirror, loadResolution, nearestResolution, pickCamera, resolutionById,
  resolutionOptions, saveCamera, saveMirror, saveResolution, type Resolution, type ResolutionId,
} from "@/lib/input/camera-settings";
import { cancelQrNative, scanQrNative } from "@/lib/platform";
// Inlined per module, not imported: Turbopack folds the env check here, so web builds drop native branches
const IS_MOBILE_APP = process.env.NEXT_PUBLIC_DESKTOP === "1" && process.env.NEXT_PUBLIC_NATIVE_TARGET === "mobile";

const FRAME_MS = 120;

type Message = "denied" | "noCamera" | "busy" | "decoderFailed" | "photoNoCode";

const errName = (e: unknown): string => (typeof e === "object" && e !== null && "name" in e ? String(e.name) : "");
/** The camera is held by another app or the native scanner is still releasing it. */
const BUSY = ["NotReadableError", "AbortError", "TrackStartError"];
const BUSY_RETRY_MS = 300;
/** A camera request still pending after this shows the photo fallback (a webview with no permission handler never answers). */
const STALL_MS = 10_000;
type Cam = { deviceId: string; label: string };
/** Image-capture extensions (Chrome, Android): not in lib.dom yet. */
type Caps = MediaTrackCapabilities & { zoom?: { min?: number; max?: number; step?: number }; torch?: boolean };
type Extra = MediaTrackConstraintSet & { zoom?: number; torch?: boolean };
type Zoom = { min: number; max: number; step: number; value: number };

function cameraAvailable(): boolean {
  return typeof window !== "undefined" && window.isSecureContext && !!navigator.mediaDevices?.getUserMedia;
}

/** The camera, decoder and progress UI with no overlay chrome: embeddable inline. */
export function QrScanBody({ onResult, onClose, closeRef }: {
  onResult: (text: string) => void;
  onClose: () => void;
  /** Filled with the stop-camera-then-close action, for a host that closes from outside (Escape, backdrop). */
  closeRef?: { current: () => void };
}) {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const assembler = useRef(new QrAssembler());
  const stopRef = useRef<() => void>(() => {});
  const doneRef = useRef(false);
  const activeRef = useRef(false); // camera effect running (starting or live)
  const nativeRelease = useRef<Promise<void>>(Promise.resolve()); // native scanner letting go of the camera
  const noResize = useRef(false); // createImageBitmap resize options rejected once: plain frames from then on
  const zoomQueue = useRef<{ busy: boolean; next?: number }>({ busy: false });
  const pausedRef = useRef(false); // stopped because the page was hidden
  const trackRef = useRef<MediaStreamTrack | null>(null);
  const wantDevice = useRef<string | undefined>(undefined); // undefined = the default (rear) camera
  const cameraResolved = useRef(false); // the remembered camera was looked up
  const lastText = useRef<string | null>(null);
  const bucket = useRef(-1); // progress quarter last announced to screen readers

  const [secure] = useState(cameraAvailable);
  const [cameraOff, setCameraOff] = useState(!secure);
  const [message, setMessage] = useState<Message | null>(null);
  const [stalled, setStalled] = useState(false); // camera request pending past STALL_MS: the request is kept
  const [progress, setProgress] = useState<AssemblerState>({ kind: "idle" });
  const [announced, setAnnounced] = useState<AssemblerState | null>(null);
  const [reads, setReads] = useState(0); // newly decoded frames, for the "QR read" tick
  const [devices, setDevices] = useState<Cam[]>([]);
  const [current, setCurrent] = useState<string | undefined>(undefined);
  const [run, setRun] = useState(0);
  const [resolution, setResolution] = useState<ResolutionId>(loadResolution);
  const [resOptions, setResOptions] = useState<Resolution[]>([...RESOLUTIONS]);
  const [actual, setActual] = useState<string | null>(null);
  const [zoom, setZoom] = useState<Zoom | null>(null);
  const [torch, setTorch] = useState<boolean | null>(null); // null: not supported
  // CSS-only: decoding reads raw frames from the <video>. A manual choice overrides the automatic one.
  const [autoMirror, setAutoMirror] = useState(false);
  const [manualMirror, setManualMirror] = useState<boolean | null>(loadMirror);
  const mirror = manualMirror ?? autoMirror;
  // Android app: the native camera scanner first; the webview scanner below takes over for animated codes
  const [nativeScan, setNativeScan] = useState(IS_MOBILE_APP);

  // Latest callbacks in a ref so a parent re-render never restarts the camera.
  const cb = useRef({ onResult, onClose });
  useEffect(() => { cb.current = { onResult, onClose }; });

  const close = useCallback(() => { stopRef.current(); cb.current.onClose(); }, []);
  useEffect(() => { if (closeRef) closeRef.current = close; }, [closeRef, close]);

  /** Shared by camera frames and photos. Returns true when scanning should stop. */
  const handle = useCallback((s: AssemblerState): boolean => {
    if (s.kind === "done") {
      if (doneRef.current) return true;
      doneRef.current = true;
      stopRef.current();
      cb.current.onResult(s.payload);
      cb.current.onClose();
      return true;
    }
    setProgress(s);
    if (s.kind === "progress") {
      // Screen readers hear about every 25%, not every frame
      const q = Math.floor(s.percent / 25);
      if (q !== bucket.current) { bucket.current = q; setAnnounced(s); }
    }
    if (s.kind === "error") { stopRef.current(); return true; }
    return false;
  }, []);

  // Again after the native scanner hands over to the hosting dialog, if any
  // Not on mount: the shell focuses the dialog after its focus trap has recorded the opener.
  const wasNative = useRef(nativeScan);
  useEffect(() => {
    if (wasNative.current && !nativeScan) rootRef.current?.closest<HTMLElement>('[role="dialog"]')?.focus();
    wasNative.current = nativeScan;
  }, [nativeScan]);
  useEffect(() => {
    // Hidden page: release the camera but keep the modal (the photo picker hides the page on
    // Android). Visible again: restart the camera if it was paused; assembled parts are kept.
    const pause = () => {
      if (!activeRef.current) return;
      stopRef.current();
      pausedRef.current = true;
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") pause();
      else if (pausedRef.current) { pausedRef.current = false; setRun((n) => n + 1); }
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", pause);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", pause);
    };
  }, []);

  // Android app: one code through the native scanner (camera preview under the transparent webview).
  // It returns a single frame, so a BC-UR or BBQr part hands over to the webview scanner, parts kept.
  useEffect(() => {
    if (!nativeScan) return;
    let live = true;
    const html = document.documentElement;
    html.dataset.qrNative = "";
    const end = () => { delete html.dataset.qrNative; };
    void scanQrNative()
      .then(async (r) => {
        end();
        if (!live) return;
        if (r === "cancelled") { close(); return; }
        if (r === "denied") {
          setCameraOff(true);
          setMessage("denied");
          setNativeScan(false);
          return;
        }
        const s = await assembler.current.push(r.text);
        if (!live) return;
        if (s.kind !== "done") setNativeScan(false);
        handle(s);
      })
      .catch(() => {
        end();
        if (live) setNativeScan(false);
      });
    return () => {
      live = false;
      end();
      // The webview camera waits for this: opening it while the native scanner holds it fails
      nativeRelease.current = cancelQrNative().catch(() => {});
    };
  }, [nativeScan, handle, close]);

  // Camera + decode loop. Restarts on camera or resolution change, "Scan again" and return from a
  // hidden page; assembled parts are kept across restarts.
  useEffect(() => {
    if (!secure || nativeScan || cameraOff) return;
    let stopped = false;
    let stream: MediaStream | null = null;
    let decoder: Awaited<ReturnType<typeof createFrameDecoder>> | null = null;
    let timer: ReturnType<typeof setInterval> | undefined;
    let busy = false;
    let stall: ReturnType<typeof setTimeout> | undefined;
    activeRef.current = true;
    const stop = () => {
      stopped = true;
      activeRef.current = false;
      clearInterval(timer);
      clearTimeout(stall);
      setStalled(false);
      trackRef.current = null;
      stream?.getTracks().forEach((tr) => tr.stop());
      decoder?.close();
      if (videoRef.current) videoRef.current.srcObject = null;
    };
    const fail = () => {
      stop();
      setCameraOff(true);
      setMessage("decoderFailed");
    };
    stopRef.current = stop;

    void (async () => {
      if (typeof createImageBitmap !== "function") { fail(); return; }
      await nativeRelease.current;
      if (stopped) return;
      if (!cameraResolved.current) {
        const remembered = loadCamera();
        if (remembered) {
          const list = (await navigator.mediaDevices.enumerateDevices?.().catch(() => undefined)) ?? [];
          wantDevice.current = pickCamera(list.filter((d) => d.kind === "videoinput"), remembered);
        }
        cameraResolved.current = true; // only once wantDevice is set: a concurrent run redoes the lookup
        if (stopped) return;
      }
      const wanted = wantDevice.current;
      const res = resolutionById(resolution);
      const base: MediaTrackConstraints = wanted
        ? { deviceId: { exact: wanted }, width: { ideal: res.width }, height: { ideal: res.height } }
        : { facingMode: "environment", width: { ideal: res.width }, height: { ideal: res.height } };
      const gum = (video: MediaTrackConstraints) => navigator.mediaDevices.getUserMedia({ video });
      // zoom: true asks for the pan-tilt-zoom permission; browsers that reject it get the plain request
      const withZoom: MediaTrackConstraints & { zoom?: boolean } = { ...base, zoom: true };
      const attempt = () => gum(withZoom).catch((e: unknown) => {
        if (e instanceof TypeError || errName(e) === "OverconstrainedError") return gum(base);
        throw e;
      });
      stall = setTimeout(() => { if (!stopped) setStalled(true); }, STALL_MS);
      try {
        try {
          stream = await attempt();
        } catch (e) {
          if (!BUSY.includes(errName(e))) throw e;
          await new Promise((r) => setTimeout(r, BUSY_RETRY_MS)); // released a moment later, often
          if (stopped) return;
          stream = await attempt();
        }
      } catch (err) {
        clearTimeout(stall);
        setStalled(false);
        if (stopped) return;
        const name = errName(err);
        // A remembered or chosen camera that fails: the default camera instead; forgotten only when
        // it is gone, not when another app holds it for a moment
        if (wanted && name !== "NotAllowedError") {
          if (!BUSY.includes(name)) forgetCamera();
          wantDevice.current = undefined;
          setRun((n) => n + 1);
          return;
        }
        setCameraOff(true);
        setMessage(name === "NotAllowedError" ? "denied" : BUSY.includes(name) ? "busy" : "noCamera");
        return;
      }
      clearTimeout(stall);
      setStalled(false);
      if (stopped) { stream.getTracks().forEach((tr) => tr.stop()); return; }
      const track = stream.getVideoTracks()[0];
      trackRef.current = track ?? null;
      const settings: MediaTrackSettings & { zoom?: number } = track?.getSettings() ?? {};
      const caps: Caps | undefined = track?.getCapabilities?.();
      setCurrent(settings.deviceId);
      setActual(settings.width && settings.height ? `${settings.width}x${settings.height}` : null);
      setResOptions(resolutionOptions(caps));
      const z = caps?.zoom;
      setZoom(z?.max && z.max > (z.min ?? 1) ? { min: z.min ?? 1, max: z.max, step: z.step || 0.1, value: settings.zoom ?? z.min ?? 1 } : null);
      setTorch(caps?.torch ? false : null);
      setAutoMirror(shouldMirrorPreview({ facingMode: settings.facingMode, label: track?.label, finePointer: hasFinePointerOnly() }));
      const video = videoRef.current;
      if (video) {
        video.srcObject = stream;
        void video.play()?.catch(() => {});
      }
      navigator.mediaDevices.enumerateDevices?.()
        .then((list) => { if (!stopped) setDevices(list.filter((d) => d.kind === "videoinput").map(({ deviceId, label }) => ({ deviceId, label }))); })
        .catch(() => {});
      let dec: Awaited<ReturnType<typeof createFrameDecoder>>;
      try {
        dec = await createFrameDecoder();
      } catch {
        if (!stopped) fail();
        return;
      }
      if (stopped) { dec.close(); return; }
      decoder = dec;
      const tick = async () => {
        const v = videoRef.current;
        if (busy || stopped || !v || v.readyState < 2 || !v.videoWidth) return;
        busy = true;
        try {
          // A worker decoder copies the frame on the main thread: downscale large (4K) frames first
          const fit = dec.maxSide && !noResize.current ? fitWithin(v.videoWidth, v.videoHeight, dec.maxSide) : null;
          let bitmap: ImageBitmap | null = null;
          if (fit) {
            try {
              bitmap = await createImageBitmap(v, { resizeWidth: fit.width, resizeHeight: fit.height, resizeQuality: "high" });
            } catch {
              noResize.current = true; // no resize support: full frames, heavier but they decode
            }
          }
          bitmap ??= await createImageBitmap(v);
          const text = await dec.decode(bitmap).finally(() => bitmap.close());
          if (stopped) return;
          if (text === null) {
            if (dec.failed) fail();
            return;
          }
          if (text !== lastText.current) { lastText.current = text; setReads((n) => n + 1); }
          const s = await assembler.current.push(text);
          if (!stopped) handle(s);
        } catch {
          // Video not ready yet, or a transient decode failure: try the next frame.
        } finally {
          busy = false;
        }
      };
      timer = setInterval(() => void tick(), FRAME_MS);
    })();
    return stop;
  }, [secure, nativeScan, cameraOff, resolution, run, handle]);

  const onPhoto = async (file: File | undefined) => {
    if (!file) return;
    setMessage(null);
    let text: string | null = null;
    try { text = await decodeImageFile(file); } catch { /* unreadable image */ }
    if (text === null) {
      setMessage("photoNoCode");
      return;
    }
    handle(await assembler.current.push(text));
  };

  const scanAgain = () => {
    assembler.current.reset();
    doneRef.current = false;
    lastText.current = null;
    bucket.current = -1;
    setAnnounced(null);
    setReads(0);
    setProgress({ kind: "idle" });
    setMessage(null);
    if (!cameraOff) setRun((n) => n + 1);
  };

  const chooseCamera = (id: string) => {
    const cam = devices.find((d) => d.deviceId === id);
    if (!cam) return;
    saveCamera(cam);
    wantDevice.current = id;
    // A mirror override was for the previous camera: back to automatic
    saveMirror(null);
    setManualMirror(null);
    setRun((n) => n + 1);
  };

  const chooseResolution = (id: ResolutionId) => {
    saveResolution(id);
    setResolution(id);
  };

  const toggleMirror = () => {
    saveMirror(!mirror);
    setManualMirror(!mirror);
  };

  const extra = (set: Extra) => trackRef.current?.applyConstraints({ advanced: [set] }).catch(() => {});
  /** One zoom applyConstraints in flight; a slider drag applies the latest value when it settles. */
  const setZoomValue = (value: number) => {
    setZoom((z) => z && { ...z, value });
    const q = zoomQueue.current;
    q.next = value;
    if (q.busy) return;
    q.busy = true;
    void (async () => {
      while (q.next !== undefined) {
        const v = q.next;
        q.next = undefined;
        await extra({ zoom: v });
      }
      q.busy = false;
    })();
  };

  const retryCamera = () => {
    setMessage(null);
    setCameraOff(false);
  };
  const toggleTorch = () => {
    const on = !torch;
    setTorch(on);
    void extra({ torch: on });
  };

  const partsText = (s: { received: number; total: number }) =>
    t("qr.progressParts", { received: s.received, total: s.total, defaultValue: "{{received}} of {{total}} parts" });

  const messageText: Record<Message, string> = {
    denied: t("qr.denied", { defaultValue: "Camera access was blocked. Allow it in the browser settings, or take a photo of the QR." }),
    noCamera: t("qr.noCamera", { defaultValue: "No camera found. Take a photo of the QR, or paste it." }),
    busy: t("qr.busy", { defaultValue: "Camera busy: another app may be using it." }),
    decoderFailed: t("qr.decoderFailed", { defaultValue: "QR decoder unavailable: take a photo or paste instead." }),
    photoNoCode: t("qr.photoNoCode", { defaultValue: "No QR code found in that photo." }),
  };

  const iconBtn = "inline-flex items-center justify-center min-h-[44px] min-w-[44px] rounded-lg text-muted hover:text-foreground transition-colors cursor-pointer focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none";
  const toggleBtn = `${iconBtn} bg-surface-inset aria-pressed:text-bitcoin aria-pressed:bg-bitcoin/15`;
  const actionBtn = "inline-flex items-center justify-center gap-2 min-h-[44px] px-4 rounded-lg bg-surface-inset text-sm text-foreground hover:bg-bitcoin/20 transition-colors cursor-pointer focus-within:ring-2 focus-within:ring-bitcoin";
  const selectCls = "min-h-[44px] min-w-0 rounded-lg bg-surface-inset border border-card-border px-2 text-sm text-foreground cursor-pointer hover:border-muted focus-visible:border-bitcoin focus-visible:outline-none";

  if (nativeScan) {
    return createPortal(
      <div id="qr-native-overlay" className="fixed inset-0 z-[300] flex flex-col items-center justify-end gap-4 p-6 pb-[max(2rem,env(safe-area-inset-bottom))]">
        <div aria-hidden="true" className="absolute inset-0 m-auto size-64 rounded-2xl border-2 border-white/80 shadow-[0_0_0_9999px_rgba(0,0,0,0.45)]" />
        <p className="relative text-sm text-white">{t("qr.nativeHint", { defaultValue: "Point the camera at a QR code" })}</p>
        <div className="relative flex flex-wrap justify-center gap-3">
          {/* Animated codes (BBQr, UR) read better in the webview scanner: resolution and progress there */}
          <button type="button" onClick={() => setNativeScan(false)} className="min-h-[48px] px-6 rounded-full bg-black/70 text-sm font-medium text-white">
            {t("qr.inAppCamera", { defaultValue: "Use in-app camera (animated QR)" })}
          </button>
          <button type="button" onClick={close} className="min-h-[48px] px-8 rounded-full bg-black/70 text-sm font-medium text-white">
            {t("common.cancel", { defaultValue: "Cancel" })}
          </button>
        </div>
      </div>,
      document.body,
    );
  }

  const resValue = nearestResolution(resolution, resOptions);

  return (
    <div ref={rootRef}>
      {!cameraOff && (
        <div className="relative bg-black">
          <video ref={videoRef} playsInline muted autoPlay className={`w-full aspect-square object-cover${mirror ? " -scale-x-100" : ""}`} />
          {/* Viewfinder: a centred square, the area the decoder reads best */}
          <div aria-hidden="true" className="pointer-events-none absolute inset-0 m-auto w-3/5 aspect-square rounded-xl border-2 border-white/80 shadow-[0_0_0_9999px_rgba(0,0,0,0.25)]" />
          {reads > 0 && (
            <motion.span
              key={reads}
              aria-hidden="true"
              data-testid="qr-read"
              initial={{ opacity: 1 }}
              animate={{ opacity: 0 }}
              transition={{ duration: 0.8, ease: "easeOut" }}
              className="absolute top-2 left-2 inline-flex items-center gap-1 rounded-full bg-black/70 px-2 py-0.5 text-xs text-white"
            >
              <Check size={12} aria-hidden="true" className="text-severity-good" />
              {t("qr.read", { defaultValue: "QR read" })}
            </motion.span>
          )}
          {actual && (
            <span className="num absolute bottom-2 right-2 rounded bg-black/70 px-1.5 py-0.5 text-xs text-white" title={t("qr.actualResolution", { defaultValue: "Resolution delivered by the camera" })}>
              {actual}
            </span>
          )}
        </div>
      )}

      <div className="p-5 space-y-3 text-sm">
        {progress.kind === "progress" && (
          <div className="space-y-1.5">
            <p className="flex justify-between text-foreground">
              <span>{partsText(progress)}</span>
              <span className="num text-muted">{progress.percent}%</span>
            </p>
            <div className="h-1.5 rounded-full bg-surface-inset overflow-hidden" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress.percent} aria-label={t("qr.progressLabel", { defaultValue: "Scan progress" })}>
              <div className="h-full bg-bitcoin transition-[width]" style={{ width: `${progress.percent}%` }} />
            </div>
          </div>
        )}
        {!cameraOff && progress.kind === "idle" && reads === 0 && (
          <p className="text-muted">{t("qr.nativeHint", { defaultValue: "Point the camera at a QR code" })}</p>
        )}
        {/* Throttled to about every 25%: per-frame updates would flood a screen reader */}
        <p className="sr-only" aria-live="polite">
          {announced?.kind === "progress" && t("qr.progressAnnounce", { received: announced.received, total: announced.total, percent: announced.percent, defaultValue: "{{received}} of {{total}} parts, {{percent}}%" })}
        </p>

        {!cameraOff && (
          <div className="flex flex-wrap items-center gap-2">
            {devices.length > 1 && (
              <>
                <label htmlFor="qr-camera" className="sr-only">{t("qr.camera", { defaultValue: "Camera" })}</label>
                <select id="qr-camera" className={`${selectCls} flex-1 basis-40`} value={devices.some((d) => d.deviceId === current) ? current : devices[0]?.deviceId} onChange={(e) => chooseCamera(e.target.value)}>
                  {devices.map((d, i) => (
                    <option key={d.deviceId || i} value={d.deviceId}>{d.label || t("qr.cameraN", { n: i + 1, defaultValue: "Camera {{n}}" })}</option>
                  ))}
                </select>
              </>
            )}
            <label htmlFor="qr-resolution" className="sr-only">{t("qr.resolution", { defaultValue: "Resolution" })}</label>
            <select id="qr-resolution" className={selectCls} value={resValue} onChange={(e) => chooseResolution(e.target.value as ResolutionId)}>
              {resOptions.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
            </select>
            <button type="button" onClick={toggleMirror} aria-pressed={mirror} className={toggleBtn} aria-label={t("qr.mirror", { defaultValue: "Mirror preview" })}>
              <FlipHorizontal size={18} aria-hidden="true" />
            </button>
            {torch !== null && (
              <button type="button" onClick={toggleTorch} aria-pressed={torch} className={toggleBtn} aria-label={t("qr.torch", { defaultValue: "Torch" })}>
                <Flashlight size={18} aria-hidden="true" />
              </button>
            )}
            {zoom && (
              <label className="flex basis-full items-center gap-2 min-h-[44px] text-muted">
                <ZoomIn size={18} aria-hidden="true" />
                <span className="sr-only">{t("qr.zoom", { defaultValue: "Zoom" })}</span>
                <input
                  type="range"
                  min={zoom.min}
                  max={zoom.max}
                  step={zoom.step}
                  value={zoom.value}
                  onChange={(e) => setZoomValue(Number(e.target.value))}
                  className="flex-1 accent-bitcoin cursor-pointer"
                />
              </label>
            )}
          </div>
        )}

        <div aria-live="polite" className="space-y-3 empty:hidden">
          {progress.kind === "error" && (
            <p className="text-severity-high">
              {progress.reason === "multisig"
                ? t("qr.multisig", { defaultValue: "Multisig wallet exports are not supported yet." })
                : t("qr.unsupported", { defaultValue: "This QR type is not supported." })}
            </p>
          )}
          {cameraOff && !secure && (
            <p className="text-muted">
              {t("qr.insecure", { defaultValue: "The camera is not available here: browsers only allow it over HTTPS or localhost, and Tor Browser turns it off. You can take a photo of a static QR instead; animated QRs need the camera." })}
            </p>
          )}
          {message && <p className="text-muted">{messageText[message]}</p>}
          {stalled && !message && (
            <p className="text-muted">
              {t("qr.stalled", { defaultValue: "The camera has not started. Allow camera access if asked, or take a photo of the QR, or paste it." })}
            </p>
          )}
        </div>

        <div className="flex flex-wrap gap-2 empty:hidden">
          {progress.kind === "error" && (
            <button type="button" onClick={scanAgain} className={actionBtn}>
              <RefreshCw size={16} aria-hidden="true" />
              {t("qr.scanAgain", { defaultValue: "Scan again" })}
            </button>
          )}
          {cameraOff && secure && message !== "decoderFailed" && (
            <button type="button" onClick={retryCamera} className={actionBtn}>
              <RefreshCw size={16} aria-hidden="true" />
              {t("qr.retryCamera", { defaultValue: "Try camera again" })}
            </button>
          )}
          {(cameraOff || stalled) && (
            <label className={actionBtn}>
              <Camera size={16} aria-hidden="true" />
              {t("qr.photo", { defaultValue: "Take a photo of the QR" })}
              <input
                type="file"
                accept="image/*"
                capture="environment"
                className="sr-only"
                onChange={(e) => { void onPhoto(e.target.files?.[0]); e.target.value = ""; }}
              />
            </label>
          )}
        </div>
      </div>
    </div>
  );
}

/** Camera modal that reads static, BC-UR and BBQr QR codes. Frame contents are never logged.
 * Overlay around QrScanBody: backdrop, title row, Escape, focus trap. */
export function QrScanner({ onResult, onClose }: { onResult: (text: string) => void; onClose: () => void }) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<() => void>(onClose);
  const close = useCallback(() => closeRef.current(), []);
  useFocusTrap(dialogRef, true);
  useEffect(() => { dialogRef.current?.focus(); }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [close]);
  const iconBtn = "inline-flex items-center justify-center min-h-[44px] min-w-[44px] rounded-lg text-muted hover:text-foreground transition-colors cursor-pointer focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none";

  return createPortal(
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.15 }}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm"
      onClick={(e) => { if (e.target === e.currentTarget) close(); }}
      // Portal events bubble to the field: keep drops on the modal away from its file-drop handler.
      onDragOver={(e) => e.stopPropagation()}
      onDrop={(e) => e.stopPropagation()}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="qr-scan-title"
        className="relative w-full max-w-md max-h-full overflow-y-auto bg-surface-elevated border border-card-border rounded-2xl shadow-2xl outline-none"
      >
        <div className="flex items-center justify-between pl-5 pr-2 py-1">
          <h2 id="qr-scan-title" className="text-base font-semibold text-foreground">
            {t("qr.title", { defaultValue: "Scan a QR code" })}
          </h2>
          <button type="button" onClick={close} className={iconBtn} aria-label={t("common.close", { defaultValue: "Close" })}>
            <X size={18} aria-hidden="true" />
          </button>
        </div>
        <QrScanBody onResult={onResult} onClose={onClose} closeRef={closeRef} />
      </div>
    </motion.div>,
    document.body,
  );
}
