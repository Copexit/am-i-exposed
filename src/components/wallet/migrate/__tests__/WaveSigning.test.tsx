// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import * as btc from "@scure/btc-signer";
import { HDKey } from "@scure/bip32";
import { bytesToHex } from "@/lib/bitcoin/hex";
import { walletKey } from "@/lib/wallet/psbt-builder";
import type { MigrationPlan } from "@/lib/wallet/migration/wave";
import { DEST, plan as makePlan } from "@/lib/wallet/migration/__tests__/fixtures";

vi.mock("react-i18next", async () => {
  const en = (await import("../../../../../public/locales/en/common.json")).default as Record<string, string>;
  const t = (k: string, o: Record<string, unknown> = {}) =>
    (en[k] ?? (typeof o.defaultValue === "string" ? o.defaultValue : k)).replace(/\{\{(\w+)\}\}/g, (raw, name: string) => (name in o ? String(o[name]) : raw));
  return { useTranslation: () => ({ t, i18n: { language: "en" } }) };
});
vi.mock("@/context/NetworkContext", () => ({
  useNetwork: () => ({ network: "signet", config: { mempoolBaseUrl: "https://mempool.space/signet/api" }, apiReady: true }),
}));

// Test-only master key: plays the hardware signer.
const MASTER = HDKey.fromMasterSeed(new Uint8Array(32).fill(9));
const FP = MASTER.fingerprint.toString(16).padStart(8, "0");
const ACCOUNT = MASTER.derive("m/84'/1'/0'");
const TPUB = new HDKey({ versions: { public: 0x043587cf, private: 0x04358394 }, publicKey: ACCOUNT.publicKey!, chainCode: ACCOUNT.chainCode!, depth: 3, index: ACCOUNT.index, parentFingerprint: ACCOUNT.parentFingerprint }).publicExtendedKey;
const DESC = `wpkh([${FP}/84h/1h/0h]${TPUB}/<0;1>/*)`;
const SOURCE = walletKey(DESC, "p2wpkh");
const NET = btc.TEST_NETWORK;
const addr = (i: number) => btc.p2wpkh(ACCOUNT.deriveChild(0).deriveChild(i).publicKey!, NET).address!;

function fund(i: number) {
  const tx = new btc.Transaction({ allowUnknownInputs: true });
  tx.addOutputAddress(addr(i), 100_000n, NET);
  tx.addInput({ txid: new Uint8Array(32).fill(i + 1), index: 0, finalScriptSig: new Uint8Array([0x51]) });
  const raw = tx.toBytes(true, false);
  return { hex: bytesToHex(raw), id: btc.Transaction.fromRaw(raw, { allowUnknownInputs: true }).id };
}
const F = [fund(0), fund(1)];

vi.mock("@/lib/api/client", () => ({
  createApiClient: () => ({
    getRecommendedFees: async () => ({ fastestFee: 5, halfHourFee: 3, hourFee: 2 }),
    getAddress: async () => ({ chain_stats: { tx_count: 0 }, mempool_stats: { tx_count: 0 } }),
    getAddressUtxos: async (a: string) => F.flatMap((f, i) => (addr(i) === a ? [{ txid: f.id, vout: 0, value: 100_000, status: { confirmed: true } }] : [])),
    getTxHex: async (id: string) => F.find(f => f.id === id)!.hex,
  }),
}));
const broadcastTx = vi.hoisted(() => vi.fn(async (_b: string, _h: string, txid: string) => ({ kind: "sent" as const, txid, mismatch: false })));
vi.mock("@/lib/api/broadcast", () => ({ broadcastTx }));
vi.mock("@/hooks/useWalletAnalysis", () => ({ fetchTipHeight: async () => 250_000 }));
const saved = vi.hoisted(() => [] as { name: string; blob: Blob }[]);
vi.mock("@/lib/download", () => ({ saveBlob: async (name: string, blob: Blob) => { saved.push({ name, blob }); return true; } }));

import { WaveSigning } from "../WaveSigning";
import { useMigrationPlan } from "@/hooks/useMigrationBroadcaster";
import { loadMigration, saveMigration } from "@/lib/wallet/migration/store";

afterEach(() => { blocked = new Set(); cleanup(); localStorage.clear(); saved.length = 0; broadcastTx.mockClear(); });

const TIP = 250_000;
const start = (mode: "app" | "pool" = "app") => makePlan(F.map((f, i) => ({
  id: `${f.id}:0`, coins: [{ txid: f.id, vout: 0, value: 100_000, address: addr(i), chain: 0 as const, index: i, confirmed: true }],
  height: TIP + 100 + i * 200, status: "planned" as const,
})), { sourceId: "src", mode });

/** WaveSigning on the stored plan, as the dialog renders it */
let blocked = new Set<string>();
function Harness() {
  const p = useMigrationPlan("src");
  return p && <WaveSigning plan={p} blocked={blocked} sourceKey={SOURCE} sourceQuery={DESC} dest={DEST} tip={TIP} onDone={() => {}} />;
}

async function buildWave(mode: "app" | "pool" = "app") {
  saveMigration(start(mode));
  const out = { get plan(): MigrationPlan { return loadMigration("src")!; } };
  render(<Harness />);
  const build = screen.getByTestId("migrate-build") as HTMLButtonElement;
  await waitFor(() => expect(build.disabled).toBe(false));
  fireEvent.click(build);
  await screen.findByTestId("migrate-download-all");
  fireEvent.click(screen.getByTestId("migrate-download-all"));
  await waitFor(() => expect(saved).toHaveLength(2));
  return out;
}

async function sign(blob: Blob, tamper = false): Promise<string> {
  const tx = btc.Transaction.fromPSBT(new Uint8Array(await blob.arrayBuffer()));
  if (tamper) tx.updateOutput(0, { amount: tx.getOutput(0).amount! - 1_000n });
  tx.sign(MASTER as unknown as Parameters<btc.Transaction["sign"]>[0]);
  tx.finalize();
  return tx.hex;
}

const load = (files: { name: string; text: string }[]) =>
  fireEvent.change(screen.getByTestId("migrate-files"), { target: { files: files.map(f => new File([f.text], f.name)) } });

describe("WaveSigning", () => {
  it("builds one PSBT per row: one input, one output, the row's locktime and fee", async () => {
    const out = await buildWave();
    expect(saved.map(s => s.name)).toEqual([`migrate-${TIP + 100}-1.psbt`, `migrate-${TIP + 300}-2.psbt`]);
    const rows = [...out.plan.rows].sort((a, b) => a.height - b.height);
    expect(rows.map(r => r.destIndex)).toEqual([0, 1]);
    for (const [i, s] of saved.entries()) {
      const tx = btc.Transaction.fromPSBT(new Uint8Array(await s.blob.arrayBuffer()));
      expect(tx.inputsLength).toBe(1);
      expect(tx.outputsLength).toBe(1);
      expect(tx.lockTime).toBe(rows[i]!.height);
      expect(100_000 - Number(tx.getOutput(0).amount)).toBe(rows[i]!.fee);
    }
  });

  it("loading both signed files marks both rows signed", async () => {
    const out = await buildWave();
    load([{ name: "a.txn", text: await sign(saved[0]!.blob) }, { name: "b.txn", text: await sign(saved[1]!.blob) }]);
    await waitFor(() => expect(out.plan.rows.map(r => r.status)).toEqual(["signed", "signed"]));
    for (const r of out.plan.rows) { expect(r.signedHex).toMatch(/^[0-9a-f]+$/); expect(r.txid).toMatch(/^[0-9a-f]{64}$/); }
    expect(broadcastTx).not.toHaveBeenCalled();
  });

  it("a signed file whose output was changed is rejected, the row stays planned", async () => {
    const out = await buildWave();
    load([{ name: "evil.txn", text: await sign(saved[0]!.blob, true) }]);
    expect((await screen.findByTestId("migrate-rejected")).textContent).toMatch(/evil\.txn/);
    expect(out.plan.rows.map(r => r.status)).toEqual(["planned", "planned"]);
  });

  it("pool mode: each signed row is sent right away", async () => {
    const out = await buildWave("pool");
    load([{ name: "a.txn", text: await sign(saved[0]!.blob) }, { name: "b.txn", text: await sign(saved[1]!.blob) }]);
    await waitFor(() => expect(out.plan.rows.map(r => r.status)).toEqual(["sent", "sent"]));
    expect(broadcastTx).toHaveBeenCalledTimes(2);
  });

  it("pool mode: a refused send stays signed and shows why", async () => {
    broadcastTx.mockImplementationOnce(async () => ({ kind: "rejected", code: -26, message: "non-final", reason: "policy" }) as never);
    const out = await buildWave("pool");
    load([{ name: "a.txn", text: await sign(saved[0]!.blob) }]);
    expect((await screen.findByTestId("migrate-row-error")).textContent).toMatch(/non-final/);
    expect(out.plan.rows.map(r => r.status).sort()).toEqual(["planned", "signed"]);
  });

  it("a row whose coin was frozen or put in a Payjoin since planning is dropped, not built", async () => {
    blocked = new Set([`${F[0]!.id}:0`]);
    saveMigration(start());
    render(<Harness />);
    const build = screen.getByTestId("migrate-build") as HTMLButtonElement;
    await waitFor(() => expect(build.disabled).toBe(false));
    fireEvent.click(build);
    fireEvent.click(await screen.findByTestId("migrate-download-all"));
    await waitFor(() => expect(saved).toHaveLength(1));
    const p = loadMigration("src")!;
    expect(p.rows[0]).toMatchObject({ status: "dead", error: "blocked" });
  });
});
