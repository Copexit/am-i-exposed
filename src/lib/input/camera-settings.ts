/** QR scanner camera settings (resolution, camera, mirror), remembered in localStorage like Sparrow's scanner. */

export const RESOLUTION_KEY = "ami-qr-resolution";
export const CAMERA_KEY = "ami-qr-camera";
export const MIRROR_KEY = "ami-qr-mirror";

export const RESOLUTIONS = [
  { id: "480p", label: "480p", width: 640, height: 480 },
  { id: "720p", label: "720p", width: 1280, height: 720 },
  { id: "1080p", label: "1080p", width: 1920, height: 1080 },
] as const; // No 4K: it adds nothing for QR codes and stalled animated scans on phones
export type Resolution = (typeof RESOLUTIONS)[number];
export type ResolutionId = Resolution["id"];
export const DEFAULT_RESOLUTION: ResolutionId = "720p";

export const resolutionById = (id: ResolutionId): Resolution => RESOLUTIONS.find((r) => r.id === id) ?? RESOLUTIONS[1];

function read(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function write(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* storage full or blocked: not remembered */ }
}

/**
 * Options the camera can deliver, from track.getCapabilities(). Unknown: all of them in a
 * browser; in the desktop app (WebKitGTK has no getCapabilities) 480p and 720p only, which
 * nearly every webcam delivers. Long and short sides are compared, since some cameras report
 * a portrait max.
 */
export function resolutionOptions(caps: { width?: { max?: number }; height?: { max?: number } } | undefined): Resolution[] {
  const w = caps?.width?.max;
  const h = caps?.height?.max;
  if (!w || !h) return process.env.NEXT_PUBLIC_DESKTOP === "1" ? RESOLUTIONS.slice(0, 2) : [...RESOLUTIONS];
  const long = Math.max(w, h);
  const short = Math.min(w, h);
  const fit = RESOLUTIONS.filter((r) => r.width <= long && r.height <= short);
  return fit.length > 0 ? fit : [RESOLUTIONS[0]];
}

/** The largest option at or below `id` (options are sorted ascending), else the smallest. */
export function nearestResolution(id: ResolutionId, options: readonly Resolution[]): ResolutionId {
  const want = resolutionById(id).width;
  return [...options].reverse().find((r) => r.width <= want)?.id ?? options[0]?.id ?? DEFAULT_RESOLUTION;
}

export function loadResolution(): ResolutionId {
  const v = read(RESOLUTION_KEY);
  if (v === "4k") return "1080p"; // removed option
  return RESOLUTIONS.find((r) => r.id === v)?.id ?? DEFAULT_RESOLUTION;
}
export const saveResolution = (id: ResolutionId) => write(RESOLUTION_KEY, id);

export interface RememberedCamera { id: string; label: string }
type Camera = Pick<MediaDeviceInfo, "deviceId" | "label">;

export function loadCamera(): RememberedCamera | null {
  try {
    const v: unknown = JSON.parse(read(CAMERA_KEY) ?? "null");
    if (v && typeof v === "object" && "id" in v && typeof v.id === "string" && "label" in v && typeof v.label === "string") return { id: v.id, label: v.label };
  } catch { /* corrupt entry */ }
  return null;
}
export const saveCamera = (c: Camera) => write(CAMERA_KEY, JSON.stringify({ id: c.deviceId, label: c.label }));
export function forgetCamera(): void {
  try { localStorage.removeItem(CAMERA_KEY); } catch { /* blocked */ }
}

/**
 * The device to open for a remembered camera: by id, then by label. Before camera permission
 * the browser hides ids and labels, so the remembered id is tried as is (a failure falls back
 * to the default camera).
 */
export function pickCamera(list: readonly Camera[], remembered: RememberedCamera): string | undefined {
  if (!list.some((d) => d.deviceId)) return remembered.id;
  return list.find((d) => d.deviceId === remembered.id)?.deviceId
    ?? (remembered.label ? list.find((d) => d.label === remembered.label)?.deviceId : undefined);
}

/** Manual mirror choice, or null for automatic (camera-mirror.ts). */
export function loadMirror(): boolean | null {
  const v = read(MIRROR_KEY);
  return v === "1" ? true : v === "0" ? false : null;
}
/** null: back to automatic. */
export function saveMirror(on: boolean | null): void {
  if (on !== null) return write(MIRROR_KEY, on ? "1" : "0");
  try { localStorage.removeItem(MIRROR_KEY); } catch { /* blocked */ }
}
