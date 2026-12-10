// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { SessionView } from "@/lib/payjoin/runner";
import type { PayjoinLock } from "@/lib/payjoin/store";

const m = vi.hoisted(() => ({
  value: { sessions: [] as SessionView[], openCount: 0, status: "ok" as "ok" | "unavailable", corrupt: [] as string[], discard: vi.fn(async () => {}) },
  network: "mainnet",
  setNetwork: vi.fn(),
  confirm: vi.fn(async () => true),
  push: vi.fn(),
  pathname: "/",
}));
vi.mock("@/hooks/usePayjoinSessions", async (orig) => ({
  ...(await orig<typeof import("@/hooks/usePayjoinSessions")>()),
  usePayjoinSessions: () => m.value,
}));
vi.mock("@/context/NetworkContext", () => ({ useNetwork: () => ({ network: m.network, setNetwork: m.setNetwork }) }));
vi.mock("@/lib/platform", async (orig) => ({ ...(await orig<typeof import("@/lib/platform")>()), confirmDialog: m.confirm }));
vi.mock("next/navigation", () => ({ usePathname: () => m.pathname, useRouter: () => ({ push: m.push }) }));
vi.mock("@/components/wallet/payjoin/PayjoinDialog", () => ({
  PayjoinDialog: (p: { sessionId?: string; onSigned: (payload: string, opts?: unknown) => void; onClose: () => void }) => (
    <div data-testid="stub-dialog">
      {p.sessionId}
      <button type="button" onClick={() => p.onSigned("cHNidP8B", { payjoin: { claim: { inputs: ["s"], outputs: ["r"] }, sessionId: p.sessionId, sent: "original" } })}>handoff</button>
    </div>
  ),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => String(o?.defaultValue ?? k).replace(/\{\{(\w+)\}\}/g, (_, n: string) => String(o?.[n] ?? "")) }),
}));

import { PayjoinHost, PayjoinPill } from "../wallet/payjoin/PayjoinPill";
import { payjoinHandoff, payjoinOpenRequest, registerPayjoinWallet } from "@/hooks/usePayjoinSessions";

const view = (id: string, network: PayjoinLock["network"] = "mainnet", screen: SessionView["screen"] = "waiting"): SessionView => ({
  lock: {
    id, network, outpoints: [`${"a".repeat(64)}:0`], recipient: { address: "bc1qrecipient", amount: 10_000 },
    mailboxHash: "0".repeat(64), originalTx: "0200", originalTxid: "0".repeat(64), state: "waiting",
    createdAt: 1, expiresAt: Date.now() + 86_400_000, updatedAt: 1,
  },
  screen,
});

beforeEach(() => {
  m.value = { sessions: [], openCount: 0, status: "ok", corrupt: [], discard: vi.fn(async () => {}) };
  m.network = "mainnet";
  m.pathname = "/";
  payjoinOpenRequest.set(null);
  vi.clearAllMocks();
});
afterEach(() => cleanup());

const both = () => render(<><PayjoinPill /><PayjoinHost /></>);

describe("PayjoinPill", () => {
  it("nothing open: no pill", () => {
    const { container } = both();
    expect(container.textContent).toBe("");
  });

  it("shows the count and opens the dialog at the session", async () => {
    m.value.sessions = [view("s1", "mainnet", "check")];
    m.value.openCount = 1;
    both();
    fireEvent.click(screen.getByRole("button", { name: /Payjoin payment in progress \(1\)/ }));
    expect((await screen.findByTestId("stub-dialog")).textContent).toContain("s1");
    expect(m.setNetwork).not.toHaveBeenCalled();
  });

  it("several open: a list to pick from", async () => {
    m.value.sessions = [view("s1"), view("s2")];
    m.value.openCount = 2;
    both();
    fireEvent.click(screen.getByRole("button", { name: /Payjoin payment in progress \(2\)/ }));
    fireEvent.click(screen.getAllByTestId("pj-pill-session")[1]!);
    expect((await screen.findByTestId("stub-dialog")).textContent).toContain("s2");
  });

  it("a session on another network opens without switching the app", async () => {
    m.value.sessions = [view("s1", "signet")];
    m.value.openCount = 1;
    both();
    fireEvent.click(screen.getByRole("button", { name: /Payjoin payment in progress/ }));
    await screen.findByTestId("stub-dialog");
    expect(m.setNetwork).not.toHaveBeenCalled();
  });

  it("the loaded wallet holding the session's coins opens it in its own workspace, not the app-wide dialog", async () => {
    m.value.sessions = [view("s1")];
    m.value.openCount = 1;
    const open = vi.fn();
    const off = registerPayjoinWallet({ outpoints: new Set([`${"a".repeat(64)}:0`]), open });
    const other = vi.fn();
    const off2 = registerPayjoinWallet({ outpoints: new Set([`${"b".repeat(64)}:0`]), open: other });
    both();
    fireEvent.click(screen.getByRole("button", { name: /Payjoin payment in progress/ }));
    expect(open).toHaveBeenCalledWith("s1");
    expect(other).not.toHaveBeenCalled();
    await act(async () => {});
    expect(screen.queryByTestId("stub-dialog")).toBeNull();
    off(); off2();
  });

  it("phones: the pill shows the icon and the count, the full text stays the accessible name and title", () => {
    m.value.sessions = [view("s1")];
    m.value.openCount = 1;
    both();
    const b = screen.getByTestId("pj-pill");
    expect(b.getAttribute("title")).toBe("Payjoin payment in progress (1)");
    expect(b.querySelector(".sm\\:hidden")?.textContent).toBe("1");
  });

  it("store unavailable: says the payment cannot be tracked", () => {
    m.value.status = "unavailable";
    both();
    expect(screen.getByText("A Payjoin payment on this device cannot be tracked right now")).toBeTruthy();
  });

  it("an unreadable record: discarded only after a confirm that says what is forgotten", async () => {
    m.value.corrupt = ["bad"];
    both();
    fireEvent.click(screen.getByRole("button", { name: /A Payjoin record on this device cannot be read/ }));
    fireEvent.click(screen.getByTestId("pj-pill-discard"));
    await waitFor(() => expect(m.value.discard).toHaveBeenCalledWith("bad"));
    expect(String((m.confirm.mock.calls[0] as unknown[])[0])).toMatch(/forgets this payment/);
  });

  it("discard refused at the confirm: nothing is dropped", async () => {
    m.value.corrupt = ["bad"];
    m.confirm.mockResolvedValueOnce(false);
    both();
    fireEvent.click(screen.getByRole("button", { name: /cannot be read/ }));
    fireEvent.click(screen.getByTestId("pj-pill-discard"));
    await waitFor(() => expect(m.confirm).toHaveBeenCalled());
    expect(m.value.discard).not.toHaveBeenCalled();
  });

  it("a progress-only corruption: the confirm says the coins stay locked", async () => {
    m.value.corrupt = ["s1"];
    m.value.sessions = [view("s1", "mainnet", "stop")];
    m.value.openCount = 1;
    both();
    fireEvent.click(screen.getByRole("button", { name: /cannot be read/ }));
    fireEvent.click(screen.getByTestId("pj-pill-discard"));
    await waitFor(() => expect(m.value.discard).toHaveBeenCalledWith("s1"));
    expect(String((m.confirm.mock.calls[0] as unknown[])[0])).toMatch(/stay locked/);
  });

  it("the dialog's hand-off goes to the scanner on the home page", async () => {
    m.value.sessions = [view("s1")];
    m.value.openCount = 1;
    m.pathname = "/observatory/";
    const got: unknown[] = [];
    const off = payjoinHandoff.subscribe(() => { const h = payjoinHandoff.take(); if (h) got.push(h); });
    both();
    fireEvent.click(screen.getByRole("button", { name: /Payjoin payment in progress/ }));
    fireEvent.click(await screen.findByText("handoff"));
    await act(async () => {});
    expect(got).toHaveLength(1);
    expect(m.push).toHaveBeenCalledWith("/");
    off();
  });
});
