import { describe, it, expect } from "vitest";
import { pickSystem, releaseAssets, systemFromHash } from "../install";

const UA = {
  linux: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  ubuntuFirefox: "Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
  windows: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
  mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
  android: "Mozilla/5.0 (Linux; Android 14; Pixel 7a) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  chromeos: "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};

describe("pickSystem", () => {
  it("opens the visitor's OS from the user agent", () => {
    expect(pickSystem("", UA.linux)).toBe("linux");
    expect(pickSystem("", UA.ubuntuFirefox)).toBe("linux");
    expect(pickSystem("", UA.windows)).toBe("windows");
    expect(pickSystem("", UA.mac)).toBe("macos");
    expect(pickSystem("", UA.chromeos)).toBe("linux");
  });

  it("gives Android (whose user agent also says Linux) the APK card", () => {
    expect(pickSystem("", UA.android)).toBe("android");
  });

  it("sends iPhone visitors, who have no app, to Umbrel", () => {
    expect(pickSystem("", UA.iphone)).toBe("umbrel");
  });

  it("lets a deep link override the user agent, old setup-guide anchors included", () => {
    expect(pickSystem("#startos", UA.android)).toBe("startos");
    expect(pickSystem("#start9", UA.windows)).toBe("startos");
    expect(pickSystem("#umbrel", UA.linux)).toBe("umbrel");
    expect(pickSystem("#WINDOWS", UA.mac)).toBe("windows");
  });

  it("ignores section anchors that are not systems", () => {
    expect(systemFromHash("#node")).toBeNull();
    expect(systemFromHash("#cors")).toBeNull();
    expect(pickSystem("#ssh-tunnel", UA.windows)).toBe("windows");
  });
});

describe("releaseAssets", () => {
  it("builds the apps.yml asset URLs for the deployed version", () => {
    const r = releaseAssets("1.2.3");
    const dl = "https://github.com/Copexit/am-i-exposed/releases/download/v1.2.3/";
    expect(r.linux.map((a) => a.url)).toEqual([`${dl}am-i-exposed_1.2.3_amd64.AppImage`, `${dl}am-i-exposed_1.2.3_amd64.deb`]);
    expect(r.windows[0].file).toBe("am-i-exposed_1.2.3_x64-setup.exe");
    expect(r.windows[1].file).toBe("am-i-exposed_1.2.3_x64_en-US.msi");
    expect(r.macos[0].file).toBe("am-i-exposed_1.2.3_universal.dmg");
    expect(r.android[0].file).toBe("am-i-exposed_1.2.3_android.apk");
    expect(r.sums).toBe(`${dl}SHA256SUMS`);
    expect(r.sumsSig).toBe(`${dl}SHA256SUMS.asc`);
  });
});
