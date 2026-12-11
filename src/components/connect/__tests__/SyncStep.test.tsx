// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { MotionGlobalConfig } from "motion/react";

vi.mock("react-i18next", async () => {
  const en = (await import("../../../../public/locales/en/common.json")).default as Record<string, string>;
  // Plurals as i18next picks them in English: the _other form for any count but 1
  const t = (k: string, o: Record<string, unknown> = {}) =>
    ((o.count !== undefined && o.count !== 1 ? en[`${k}_other`] : undefined) ?? en[k] ?? (typeof o.defaultValue === "string" ? o.defaultValue : k)).replace(/\{\{(\w+)\}\}/g, (raw, n: string) => (n in o ? String(o[n]) : raw));
  return {
    useTranslation: () => ({ t, i18n: { language: "en" } }),
    Trans: ({ i18nKey, values }: { i18nKey: string; values?: Record<string, unknown> }) => <>{t(i18nKey, values).replace(/<\/?mono>/g, "")}</>,
    initReactI18next: { type: "3rdParty", init: () => {} },
  };
});

const net = { isUmbrel: false, customApiUrl: null as string | null, config: { mempoolBaseUrl: "https://mempool.space/api" } };
vi.mock("@/context/NetworkContext", () => ({ useNetwork: () => net }));

import { SyncStep } from "../SyncStep";
import type { ConnectWallet } from "../ConnectWalletSheet";

const FETCHING: ConnectWallet = {
  phase: "fetching", result: null, descriptor: null, saved: null, snapshotKey: null,
  progress: { fetched: 3, total: 0 }, traceProgress: null, gapLimit: 20, savedBefore: false,
};
const SLOW = "Using the public API - this may take several minutes. For faster scans, connect a personal mempool instance.";

beforeAll(() => { MotionGlobalConfig.skipAnimations = true; });
beforeEach(() => Object.assign(net, { isUmbrel: false, customApiUrl: null, config: { mempoolBaseUrl: "https://mempool.space/api" } }));
afterEach(cleanup);

describe("SyncStep", () => {
  it('shows the host for mempool.space and "your node" on Umbrel', () => {
    const { rerender } = render(<SyncStep wallet={FETCHING} chains={2} />);
    expect(screen.getByText("Looking up 40 addresses on mempool.space")).toBeTruthy();
    Object.assign(net, { isUmbrel: true, config: { mempoolBaseUrl: "/api" } });
    rerender(<SyncStep wallet={{ ...FETCHING }} chains={1} />);
    expect(screen.getByText("Looking up 20 addresses on your node")).toBeTruthy();
  });

  it("an own node shows its host; the count follows the scan past the first window", () => {
    Object.assign(net, { customApiUrl: "https://node.example.org/api", config: { mempoolBaseUrl: "https://node.example.org/api" } });
    render(<SyncStep wallet={{ ...FETCHING, progress: { fetched: 57, total: 0 } }} chains={2} />);
    expect(screen.getByText("Looking up 57 addresses on node.example.org")).toBeTruthy();
  });

  it("names what step 4 names: Umbrel with a custom server shows that server, mempool's onion shows mempool.space", () => {
    Object.assign(net, { isUmbrel: true, customApiUrl: "https://node.example.org/api" });
    const { rerender } = render(<SyncStep wallet={FETCHING} chains={2} />);
    expect(screen.getByText("Looking up 40 addresses on node.example.org")).toBeTruthy();
    Object.assign(net, { isUmbrel: false, customApiUrl: "http://mempoolhqx4isw62xs7abwphsq7ldayuidyx2v2oethdhhj6mlo2r6ad.onion/api" });
    rerender(<SyncStep wallet={{ ...FETCHING }} chains={2} />);
    expect(screen.getByText("Looking up 40 addresses on mempool.space")).toBeTruthy();
    expect(screen.getByText(SLOW)).toBeTruthy();
  });

  it("shows the slow note on a public API only", () => {
    const { rerender } = render(<SyncStep wallet={FETCHING} chains={2} />);
    expect(screen.getByText(SLOW)).toBeTruthy();
    Object.assign(net, { customApiUrl: "http://192.168.1.5:3006/api", config: { mempoolBaseUrl: "http://192.168.1.5:3006/api" } });
    rerender(<SyncStep wallet={{ ...FETCHING }} chains={2} />);
    expect(screen.queryByText(SLOW)).toBeNull();
    Object.assign(net, { isUmbrel: true, customApiUrl: null, config: { mempoolBaseUrl: "/api" } });
    rerender(<SyncStep wallet={{ ...FETCHING }} chains={2} />);
    expect(screen.queryByText(SLOW)).toBeNull();
  });

  it("no host line before the scan knows its window", () => {
    render(<SyncStep wallet={{ ...FETCHING, phase: "deriving", gapLimit: null }} chains={2} />);
    expect(screen.queryByText(/Looking up/)).toBeNull();
  });
});
