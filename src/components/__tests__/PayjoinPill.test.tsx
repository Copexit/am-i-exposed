// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { SessionView } from "@/lib/payjoin/runner";
import type { PayjoinLock, ReceiveLock } from "@/lib/payjoin/store";
import type { ReceiveView } from "@/hooks/usePayjoinSessions";

const m = vi.hoisted(() => ({
  value: { sessions: [] as SessionView[], receives: [] as ReceiveView[], openCount: 0, status: "ok" as "ok" | "unavailable", corrupt: [] as string[], discard: vi.fn(async () => {}) },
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
import { payjoinHandoff, payjoinOpenRequest, receiveOpenRequest, registerPayjoinWallet, registerReceiveWallet } from "@/hooks/usePayjoinSessions";

const view = (id: string, network: PayjoinLock["network"] = "mainnet", screen: SessionView["screen"] = "waiting"): SessionView => ({
  lock: {
    id, network, outpoints: [`${"a".repeat(64)}:0`], recipient: { address: "bc1qrecipient", amount: 10_000 },
    mailboxHash: "0".repeat(64), originalTx: "0200", originalTxid: "0".repeat(64), state: "waiting",
    createdAt: 1, expiresAt: Date.now() + 86_400_000, updatedAt: 1,
  },
  screen,
});

const rxView = (id: string, screen: ReceiveView["screen"] = "open", over: Partial<ReceiveLock> = {}): ReceiveView => ({
  lock: {
    role: "receive", id, network: "mainnet", walletId: "w1", address: "bc1qreceive", amount: 50_000, directory: "https://d.example",
    uri: "bitcoin:bc1qreceive?pj=x", mailboxHash: "ab".repeat(32), state: screen === "sign" ? "sign" : "open", openedAt: 1,
    createdAt: 2, expiresAt: Date.now() + 86_400_000, updatedAt: 2, ...over,
  },
  screen,
});

beforeEach(() => {
  m.value = { sessions: [], receives: [], openCount: 0, status: "ok", corrupt: [], discard: vi.fn(async () => {}) };
  m.network = "mainnet";
  m.pathname = "/";
  payjoinOpenRequest.set(null);
  receiveOpenRequest.set(null);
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
    fireEvent.click(screen.getByRole("button", { name: /Payjoin in progress \(1\)/ }));
    expect((await screen.findByTestId("stub-dialog")).textContent).toContain("s1");
    expect(m.setNetwork).not.toHaveBeenCalled();
  });

  it("several open: a list to pick from", async () => {
    m.value.sessions = [view("s1"), view("s2")];
    m.value.openCount = 2;
    both();
    fireEvent.click(screen.getByRole("button", { name: /Payjoin in progress \(2\)/ }));
    fireEvent.click(screen.getAllByTestId("pj-pill-session")[1]!);
    expect((await screen.findByTestId("stub-dialog")).textContent).toContain("s2");
  });

  it("a session on another network opens without switching the app", async () => {
    m.value.sessions = [view("s1", "signet")];
    m.value.openCount = 1;
    both();
    fireEvent.click(screen.getByRole("button", { name: /Payjoin in progress/ }));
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
    fireEvent.click(screen.getByRole("button", { name: /Payjoin in progress/ }));
    expect(open).toHaveBeenCalledWith("s1");
    expect(other).not.toHaveBeenCalled();
    await act(async () => {});
    expect(screen.queryByTestId("stub-dialog")).toBeNull();
    off(); off2();
  });

  it("opened app-wide just before the wallet holding its coins registered: the session moves to that wallet", async () => {
    m.value.sessions = [view("s1")];
    m.value.openCount = 1;
    both();
    fireEvent.click(screen.getByRole("button", { name: /Payjoin in progress/ }));
    expect(payjoinOpenRequest.get()).toBe("s1");
    const other = vi.fn();
    const off2 = registerPayjoinWallet({ outpoints: new Set([`${"b".repeat(64)}:0`]), open: other });
    expect(payjoinOpenRequest.get()).toBe("s1");
    const open = vi.fn();
    const off = registerPayjoinWallet({ outpoints: new Set([`${"a".repeat(64)}:0`]), open });
    expect(open).toHaveBeenCalledWith("s1");
    expect(other).not.toHaveBeenCalled();
    expect(payjoinOpenRequest.get()).toBeNull();
    await act(async () => {});
    expect(screen.queryByTestId("stub-dialog")).toBeNull();
    off(); off2();
  });

  it("phones: the pill shows the icon and the count, the full text stays the accessible name and title", () => {
    m.value.sessions = [view("s1")];
    m.value.openCount = 1;
    both();
    const b = screen.getByTestId("pj-pill");
    expect(b.getAttribute("title")).toBe("Payjoin in progress (1)");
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
    fireEvent.click(screen.getByRole("button", { name: /Payjoin in progress/ }));
    fireEvent.click(await screen.findByText("handoff"));
    await act(async () => {});
    expect(got).toHaveLength(1);
    expect(m.push).toHaveBeenCalledWith("/");
    off();
  });

  it("one send and one receive: \"Payjoin in progress (2)\", a list with Paying and Receiving", () => {
    m.value.sessions = [view("s1")];
    m.value.receives = [rxView("r1")];
    m.value.openCount = 2;
    both();
    const pill = screen.getByRole("button", { name: "Payjoin in progress (2)" });
    expect(pill.className).toContain("text-bitcoin");
    fireEvent.click(pill);
    expect(screen.getByTestId("pj-pill-session").textContent).toContain("Paying 10,000 sats");
    expect(screen.getByTestId("pj-pill-receive").textContent).toContain("Receiving 50,000 sats");
    fireEvent.click(screen.getByTestId("pj-pill-receive"));
    expect(receiveOpenRequest.get()).toBe("r1");
  });

  it("a receive in sign turns the pill amber and says a signature is needed", () => {
    m.value.receives = [rxView("r1", "sign", { amount: undefined })];
    m.value.openCount = 1;
    both();
    const pill = screen.getByTestId("pj-pill");
    expect(pill.className).toContain("text-severity-medium");
    expect(pill.className).not.toContain("text-bitcoin");
    expect(pill.getAttribute("aria-label")).toBe("Payjoin in progress (1). Signature needed");
    // The only open session: the pill opens its receive screen
    fireEvent.click(pill);
    expect(receiveOpenRequest.get()).toBe("r1");
  });

  it("a receive outcome already shown is not listed", () => {
    m.value.sessions = [view("s1"), view("s2")];
    m.value.receives = [rxView("r1", "received-plain", { state: "received-plain", seenAt: 5 })];
    m.value.openCount = 2;
    both();
    fireEvent.click(screen.getByRole("button", { name: "Payjoin in progress (2)" }));
    expect(screen.getAllByTestId("pj-pill-session")).toHaveLength(2);
    expect(screen.queryByTestId("pj-pill-receive")).toBeNull();
  });

  it("Review Focus 2: a receive in sign whose wallet is not open says \"Open this wallet to sign\" with the countdown; the request waits for the wallet", () => {
    m.value.receives = [rxView("r1", "sign", { signDeadline: Date.now() + 9 * 60_000 + 30_000 })];
    m.value.openCount = 1;
    both();
    fireEvent.click(screen.getByTestId("pj-pill"));
    const entry = screen.getByTestId("pj-pill-receive");
    expect(entry.textContent).toContain("Open this wallet to sign");
    expect(entry.textContent).toMatch(/Sign within 9:(29|30)/);
    // Opening the wallet later shows its sign screen (WalletResults consumes the request)
    expect(receiveOpenRequest.get()).toBe("r1");
    fireEvent.click(entry);
    expect(screen.getByTestId("pj-pill-receive")).toBeTruthy();
  });

  it("a receive being checked whose wallet is not open says the wallet must be open", () => {
    m.value.receives = [rxView("r1", "working", { state: "checking" })];
    m.value.openCount = 1;
    both();
    fireEvent.click(screen.getByTestId("pj-pill"));
    expect(screen.getByTestId("pj-pill-receive").textContent).toContain("Open this wallet so it can be checked.");
  });

  it("with the wallet open, the only receive opens its screen at once", () => {
    const off = registerReceiveWallet("w1", async () => null);
    m.value.receives = [rxView("r1", "sign", { signDeadline: Date.now() + 60_000 })];
    m.value.openCount = 1;
    both();
    fireEvent.click(screen.getByTestId("pj-pill"));
    expect(receiveOpenRequest.get()).toBe("r1");
    expect(screen.queryByTestId("pj-pill-receive")).toBeNull();
    off();
  });
});

