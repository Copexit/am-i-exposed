// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  RESOLUTIONS, resolutionOptions, loadResolution, saveResolution, nearestResolution,
  loadCamera, saveCamera, pickCamera, loadMirror, saveMirror, forgetCamera, CAMERA_KEY,
} from "../camera-settings";

const ids = (o: { id: string }[]) => o.map((r) => r.id);
const cam = (deviceId: string, label = "") => ({ deviceId, label });

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllEnvs());

describe("resolutionOptions", () => {
  it("offers no 4K", () => {
    expect(ids([...RESOLUTIONS])).toEqual(["480p", "720p", "1080p"]);
  });

  it("lists all three in a browser when the camera reports no capabilities", () => {
    expect(ids(resolutionOptions(undefined))).toEqual(["480p", "720p", "1080p"]);
    expect(ids(resolutionOptions({}))).toEqual(["480p", "720p", "1080p"]);
  });

  it("offers only 480p and 720p in the desktop app when the camera reports no capabilities (WebKitGTK)", () => {
    vi.stubEnv("NEXT_PUBLIC_DESKTOP", "1");
    expect(ids(resolutionOptions(undefined))).toEqual(["480p", "720p"]);
    expect(ids(resolutionOptions({}))).toEqual(["480p", "720p"]);
  });

  it("a 4K camera tops out at 1080p", () => {
    expect(ids(resolutionOptions({ width: { max: 3840 }, height: { max: 2160 } }))).toEqual(["480p", "720p", "1080p"]);
  });

  it("keeps only the options within width.max / height.max", () => {
    expect(ids(resolutionOptions({ width: { max: 1920 }, height: { max: 1080 } }))).toEqual(["480p", "720p", "1080p"]);
    expect(ids(resolutionOptions({ width: { max: 1280 }, height: { max: 960 } }))).toEqual(["480p", "720p"]);
  });

  it("compares long and short sides, so a portrait-reporting camera keeps its options", () => {
    expect(ids(resolutionOptions({ width: { max: 1080 }, height: { max: 1920 } }))).toEqual(["480p", "720p", "1080p"]);
  });

  it("never returns an empty list", () => {
    expect(ids(resolutionOptions({ width: { max: 320 }, height: { max: 240 } }))).toEqual(["480p"]);
  });
});

describe("remembered resolution", () => {
  it("defaults to 720p and ignores garbage", () => {
    expect(loadResolution()).toBe("720p");
    localStorage.setItem("ami-qr-resolution", "8k");
    expect(loadResolution()).toBe("720p");
  });

  it("a remembered 4K choice becomes 1080p", () => {
    localStorage.setItem("ami-qr-resolution", "4k");
    expect(loadResolution()).toBe("1080p");
  });

  it("round-trips", () => {
    saveResolution("1080p");
    expect(localStorage.getItem("ami-qr-resolution")).toBe("1080p");
    expect(loadResolution()).toBe("1080p");
  });

  it("falls back to the nearest supported option", () => {
    const opts = RESOLUTIONS.slice(0, 2);
    expect(nearestResolution("1080p", opts)).toBe("720p");
    expect(nearestResolution("480p", opts)).toBe("480p");
  });
});

describe("remembered camera", () => {
  it("round-trips id and label; garbage is ignored", () => {
    expect(loadCamera()).toBeNull();
    saveCamera(cam("abc", "Back camera"));
    expect(loadCamera()).toEqual({ id: "abc", label: "Back camera" });
    forgetCamera();
    expect(loadCamera()).toBeNull();
    saveCamera(cam("abc", "Back camera"));
    localStorage.setItem(CAMERA_KEY, "{bad");
    expect(loadCamera()).toBeNull();
    localStorage.setItem(CAMERA_KEY, JSON.stringify({ id: 3 }));
    expect(loadCamera()).toBeNull();
  });

  it("pickCamera matches by id, then by label", () => {
    const list = [cam("a", "Front"), cam("b", "Back")];
    expect(pickCamera(list, { id: "b", label: "Back" })).toBe("b");
    expect(pickCamera(list, { id: "gone", label: "Back" })).toBe("b");
    expect(pickCamera(list, { id: "gone", label: "USB" })).toBeUndefined();
  });

  it("before permission (blank ids) tries the remembered id", () => {
    expect(pickCamera([cam(""), cam("")], { id: "b", label: "Back" })).toBe("b");
  });
});

describe("remembered mirror", () => {
  it("is auto (null) until set", () => {
    expect(loadMirror()).toBeNull();
    saveMirror(true);
    expect(loadMirror()).toBe(true);
    saveMirror(false);
    expect(loadMirror()).toBe(false);
    saveMirror(null);
    expect(loadMirror()).toBeNull();
  });
});
