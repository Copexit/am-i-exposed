// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { detectPreferredLanguage } from "../config";

const langs = (list: string[]) => vi.spyOn(navigator, "languages", "get").mockReturnValue(list);

describe("detectPreferredLanguage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("takes the first system language the app has, not only the first one", () => {
    langs(["it-IT", "es-ES", "en-US"]);
    expect(detectPreferredLanguage()).toBe("es");
  });

  it("falls back to English when none is available", () => {
    langs(["it-IT", "ja-JP"]);
    expect(detectPreferredLanguage()).toBe("en");
  });

  it("a language chosen in the app wins", () => {
    langs(["es-ES"]);
    localStorage.setItem("ami-language", "de");
    expect(detectPreferredLanguage()).toBe("de");
  });
});
