// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, o: { defaultValue?: string } = {}) => o.defaultValue ?? k }),
}));
const net = vi.hoisted(() => ({ isUmbrel: false }));
vi.mock("@/context/NetworkContext", () => ({ useNetwork: () => ({ isUmbrel: net.isUmbrel }) }));

afterEach(() => { cleanup(); net.isUmbrel = false; vi.unstubAllEnvs(); vi.resetModules(); });

describe("SpendingWarning", () => {
  it("is absent in the native apps", async () => {
    vi.stubEnv("NEXT_PUBLIC_DESKTOP", "1");
    vi.resetModules();
    const { SpendingWarning } = await import("../SpendingWarning");
    const { container } = render(<SpendingWarning network="mainnet" />);
    expect(container.textContent).toBe("");
  });

  it("is absent on Umbrel", async () => {
    net.isUmbrel = true;
    const { SpendingWarning } = await import("../SpendingWarning");
    const { container } = render(<SpendingWarning network="mainnet" />);
    expect(container.textContent).toBe("");
  });

  it("is a faint line on signet, with no links", async () => {
    const { SpendingWarning } = await import("../SpendingWarning");
    render(<SpendingWarning network="signet" />);
    expect(screen.getByTestId("spending-warning-low").textContent).toContain("Practice network.");
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("is a medium panel with both links on mainnet", async () => {
    const { SpendingWarning } = await import("../SpendingWarning");
    render(<SpendingWarning network="mainnet" />);
    expect(screen.getByTestId("spending-warning-medium").textContent).toContain("A changed copy could swap the address being paid.");
    expect(screen.getByRole("link", { name: "Get the app" }).getAttribute("href")).toMatch(/^\/install\/?$/);
    expect(screen.getByRole("link", { name: "Self-host" }).getAttribute("href")).toMatch(/^\/install\/?#umbrel$/);
  });
});
