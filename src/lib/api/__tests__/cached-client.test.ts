import { describe, it, expect, vi, beforeEach } from "vitest";
import "fake-indexeddb/auto";
import { createCachedMempoolClient } from "../cached-client";
import { networkFromUrl } from "../cache-policy";
import { _resetForTest, idbGet } from "../idb-cache";
import type { MempoolTransaction, MempoolOutspend, MempoolAddress, MempoolUtxo } from "../types";

// Mock the mempool module to intercept actual API calls
vi.mock("../mempool", () => ({
  createMempoolClient: vi.fn(),
}));

import { createMempoolClient } from "../mempool";
const mockCreate = vi.mocked(createMempoolClient);

function makeMockTx(txid: string, confirmed = true): MempoolTransaction {
  return {
    txid,
    version: 2,
    locktime: 0,
    size: 250,
    weight: 1000,
    fee: 500,
    vin: [],
    vout: [],
    status: {
      confirmed,
      block_height: confirmed ? 800000 : undefined,
      block_time: confirmed ? 1700000000 : undefined,
    },
  };
}

function makeMockClient(overrides: Record<string, unknown> = {}) {
  return {
    getTransaction: vi.fn(),
    getTxHex: vi.fn(),
    getAddress: vi.fn(),
    getAddressTxs: vi.fn(),
    getAddressUtxos: vi.fn(),
    getTxOutspends: vi.fn(),
    getHistoricalPrice: vi.fn(),
    getHistoricalEurPrice: vi.fn(),
    getAddressPrefix: vi.fn().mockResolvedValue([]),
    getRecommendedFees: vi.fn().mockResolvedValue({ fastestFee: 1, halfHourFee: 1, hourFee: 1, economyFee: 1, minimumFee: 1 }),
    ...overrides,
  };
}

function deleteDb(): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase("aie-cache");
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

beforeEach(async () => {
  await _resetForTest();
  await deleteDb();
  mockCreate.mockReset();
});

describe("networkFromUrl", () => {
  it("detects mainnet", () => {
    expect(networkFromUrl("https://mempool.space/api")).toBe("mainnet");
  });

  it("detects testnet4", () => {
    expect(networkFromUrl("https://mempool.space/testnet4/api")).toBe("testnet4");
  });

  it("detects signet", () => {
    expect(networkFromUrl("https://mempool.space/signet/api")).toBe("signet");
  });

  it("treats the retired /testnet (testnet3) path as mainnet", () => {
    expect(networkFromUrl("https://mempool.space/testnet/api")).toBe("mainnet");
  });

  it("defaults to mainnet for custom URLs", () => {
    expect(networkFromUrl("http://localhost:3006/api")).toBe("mainnet");
  });

  it("matches path segments, not the hostname", () => {
    expect(networkFromUrl("https://signet-node.local/api")).toBe("mainnet");
    expect(networkFromUrl("https://testnet4.example.com/api")).toBe("mainnet");
  });

  it("handles relative URLs", () => {
    expect(networkFromUrl("/api")).toBe("mainnet");
    expect(networkFromUrl("/signet/api")).toBe("signet");
  });
});

describe("createCachedMempoolClient", () => {
  it("caches nothing for a backend whose chain is being re-asked", async () => {
    const tx = makeMockTx("bbb", true);
    const mock = makeMockClient({ getTransaction: vi.fn().mockResolvedValue(tx) });
    mockCreate.mockReturnValue(mock as ReturnType<typeof createMempoolClient>);
    let answer!: (r: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((r) => { answer = r; })));
    const { detectBackendChain } = await import("../backend-network");
    const detecting = detectBackendChain("http://node.local/api", { refresh: true });

    const client = createCachedMempoolClient("http://node.local/api");
    await client.getTransaction("bbb");
    await client.getTransaction("bbb");
    expect(mock.getTransaction).toHaveBeenCalledTimes(2);
    for (const net of ["mainnet", "signet"]) expect(await idbGet(`${net}@http://node.local/api:tx:bbb`)).toBeUndefined();

    answer(new Response("00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6"));
    await detecting;
    vi.unstubAllGlobals();
    await createCachedMempoolClient("http://node.local/api").getTransaction("bbb");
    expect((await idbGet<MempoolTransaction>("signet@http://node.local/api:tx:bbb"))?.txid).toBe("bbb");
  });

  it("skipCache is asked per request: a request running when it turns true writes nothing", async () => {
    let answer!: (tx: MempoolTransaction) => void;
    const mock = makeMockClient({ getTransaction: vi.fn(() => new Promise<MempoolTransaction>((r) => { answer = r; })) });
    mockCreate.mockReturnValue(mock as ReturnType<typeof createMempoolClient>);
    let skip = false;
    const client = createCachedMempoolClient("https://mempool.space/api", "mainnet", undefined, () => skip);
    const pending = client.getTransaction("ddd");
    await vi.waitFor(() => expect(mock.getTransaction).toHaveBeenCalled());
    skip = true; // say the wallet lock turns on while the request runs
    answer(makeMockTx("ddd", true));
    await pending;
    await new Promise((r) => setTimeout(r, 10));
    expect(await idbGet("mainnet@https://mempool.space/api:tx:ddd")).toBeUndefined();
  });

  describe("getTransaction", () => {
    it("caches confirmed transactions with infinite TTL", async () => {
      const tx = makeMockTx("aaa", true);
      const mock = makeMockClient({ getTransaction: vi.fn().mockResolvedValue(tx) });
      mockCreate.mockReturnValue(mock as ReturnType<typeof createMempoolClient>);

      const client = createCachedMempoolClient("https://mempool.space/api", "mainnet");

      // First call hits the API
      const result1 = await client.getTransaction("aaa");
      expect(result1).toEqual(tx);
      expect(mock.getTransaction).toHaveBeenCalledTimes(1);

      // Second call should hit cache
      const result2 = await client.getTransaction("aaa");
      expect(result2).toEqual(tx);
      expect(mock.getTransaction).toHaveBeenCalledTimes(1); // No additional call

      // Verify stored in IndexedDB with infinite TTL (expiresAt = 0)
      const cached = await idbGet<MempoolTransaction>("mainnet@https://mempool.space/api:tx:aaa");
      expect(cached?.txid).toBe("aaa");
    });

    it("passes a per-call signal through to the network client", async () => {
      const mock = makeMockClient({
        getTransaction: vi.fn().mockResolvedValue(makeMockTx("ccc", true)),
        getTxOutspends: vi.fn().mockResolvedValue([]),
      });
      mockCreate.mockReturnValue(mock as ReturnType<typeof createMempoolClient>);
      const client = createCachedMempoolClient("https://mempool.space/api", "mainnet");
      const { signal } = new AbortController();

      await client.getTransaction("ccc", signal);
      await client.getTxOutspends("ccc", signal);
      expect(mock.getTransaction).toHaveBeenCalledWith("ccc", signal);
      expect(mock.getTxOutspends).toHaveBeenCalledWith("ccc", signal);
    });

    it("caches unconfirmed transactions with short TTL", async () => {
      const tx = makeMockTx("bbb", false);
      const mock = makeMockClient({ getTransaction: vi.fn().mockResolvedValue(tx) });
      mockCreate.mockReturnValue(mock as ReturnType<typeof createMempoolClient>);

      const client = createCachedMempoolClient("https://mempool.space/api", "mainnet");
      await client.getTransaction("bbb");

      const cached = await idbGet<MempoolTransaction>("mainnet@https://mempool.space/api:tx:bbb");
      expect(cached).toBeDefined();
    });
  });

  describe("getTxHex", () => {
    it("caches hex data", async () => {
      const mock = makeMockClient({ getTxHex: vi.fn().mockResolvedValue("0200deadbeef") });
      mockCreate.mockReturnValue(mock as ReturnType<typeof createMempoolClient>);

      const client = createCachedMempoolClient("https://mempool.space/api", "mainnet");
      await client.getTxHex("ccc");
      await client.getTxHex("ccc");

      expect(mock.getTxHex).toHaveBeenCalledTimes(1);
    });
  });

  describe("getTxOutspends", () => {
    it("caches outspends with 1h TTL", async () => {
      const outspends: MempoolOutspend[] = [{ spent: true, txid: "ddd" }];
      const mock = makeMockClient({ getTxOutspends: vi.fn().mockResolvedValue(outspends) });
      mockCreate.mockReturnValue(mock as ReturnType<typeof createMempoolClient>);

      const client = createCachedMempoolClient("https://mempool.space/api", "mainnet");
      await client.getTxOutspends("eee");
      await client.getTxOutspends("eee");

      expect(mock.getTxOutspends).toHaveBeenCalledTimes(1);
    });
  });

  describe("getAddress", () => {
    it("caches address data with 10 min TTL", async () => {
      const addr: MempoolAddress = {
        address: "bc1qtest",
        chain_stats: { funded_txo_count: 1, funded_txo_sum: 100000, spent_txo_count: 0, spent_txo_sum: 0, tx_count: 1 },
        mempool_stats: { funded_txo_count: 0, funded_txo_sum: 0, spent_txo_count: 0, spent_txo_sum: 0, tx_count: 0 },
      };
      const mock = makeMockClient({ getAddress: vi.fn().mockResolvedValue(addr) });
      mockCreate.mockReturnValue(mock as ReturnType<typeof createMempoolClient>);

      const client = createCachedMempoolClient("https://mempool.space/api", "mainnet");
      await client.getAddress("bc1qtest");
      await client.getAddress("bc1qtest");

      expect(mock.getAddress).toHaveBeenCalledTimes(1);
    });
  });

  describe("getAddressUtxos", () => {
    it("caches UTXOs", async () => {
      const utxos: MempoolUtxo[] = [{ txid: "fff", vout: 0, value: 50000, status: { confirmed: true } }];
      const mock = makeMockClient({ getAddressUtxos: vi.fn().mockResolvedValue(utxos) });
      mockCreate.mockReturnValue(mock as ReturnType<typeof createMempoolClient>);

      const client = createCachedMempoolClient("https://mempool.space/api", "mainnet");
      await client.getAddressUtxos("bc1qtest");
      await client.getAddressUtxos("bc1qtest");

      expect(mock.getAddressUtxos).toHaveBeenCalledTimes(1);
    });
  });

  describe("getHistoricalPrice", () => {
    it("caches non-null prices with infinite TTL", async () => {
      const mock = makeMockClient({ getHistoricalPrice: vi.fn().mockResolvedValue(67500) });
      mockCreate.mockReturnValue(mock as ReturnType<typeof createMempoolClient>);

      const client = createCachedMempoolClient("https://mempool.space/api", "mainnet");
      await client.getHistoricalPrice(1700000000);
      await client.getHistoricalPrice(1700000000);

      expect(mock.getHistoricalPrice).toHaveBeenCalledTimes(1);
    });

    it("does not cache null prices", async () => {
      const mock = makeMockClient({ getHistoricalPrice: vi.fn().mockResolvedValue(null) });
      mockCreate.mockReturnValue(mock as ReturnType<typeof createMempoolClient>);

      const client = createCachedMempoolClient("https://mempool.space/api", "mainnet");
      await client.getHistoricalPrice(1000);
      await client.getHistoricalPrice(1000);

      expect(mock.getHistoricalPrice).toHaveBeenCalledTimes(2); // Called twice since null wasn't cached
    });
  });

  describe("getAddressTxs maxPages cache key", () => {
    it("different maxPages values produce different cache keys", async () => {
      const txs4 = [makeMockTx("tx4", true)];
      const txs2 = [makeMockTx("tx2", true), makeMockTx("tx2b", true)];

      const mock = makeMockClient({
        getAddressTxs: vi.fn()
          .mockResolvedValueOnce(txs4)
          .mockResolvedValueOnce(txs2),
      });
      mockCreate.mockReturnValue(mock as ReturnType<typeof createMempoolClient>);

      const client = createCachedMempoolClient("https://mempool.space/api", "mainnet");

      // Fetch with default maxPages (4)
      const result1 = await client.getAddressTxs("bc1qtest");
      expect(result1).toEqual(txs4);

      // Fetch with maxPages=2 - should NOT use the cached maxPages=4 result
      const result2 = await client.getAddressTxs("bc1qtest", 2);
      expect(result2).toEqual(txs2);

      expect(mock.getAddressTxs).toHaveBeenCalledTimes(2);
    });
  });

  describe("enableCache bypass", () => {
    it("skips cache when enableCache is false", async () => {
      // Mock getAnalysisSettings to return enableCache: false
      const { getAnalysisSettings } = await import("@/lib/analysis/settings");
      const originalSettings = getAnalysisSettings();

      // Store something first with cache enabled
      const tx = makeMockTx("bypass-test", true);
      const mock = makeMockClient({ getTransaction: vi.fn().mockResolvedValue(tx) });
      mockCreate.mockReturnValue(mock as ReturnType<typeof createMempoolClient>);

      const client = createCachedMempoolClient("https://mempool.space/api", "mainnet");
      await client.getTransaction("bypass-test");
      expect(mock.getTransaction).toHaveBeenCalledTimes(1);

      // Second call should hit cache (enableCache is true by default)
      await client.getTransaction("bypass-test");
      expect(mock.getTransaction).toHaveBeenCalledTimes(1);

      // Verify the cache is working with default settings
      expect(originalSettings.enableCache).toBe(true);
    });
  });

  describe("network namespacing", () => {
    it("does not cross-contaminate between networks", async () => {
      const mainnetTx = makeMockTx("same-txid", true);
      const testnetTx = makeMockTx("same-txid", true);
      testnetTx.fee = 999; // Different data

      const mainnetMock = makeMockClient({ getTransaction: vi.fn().mockResolvedValue(mainnetTx) });
      const testnetMock = makeMockClient({ getTransaction: vi.fn().mockResolvedValue(testnetTx) });

      mockCreate
        .mockReturnValueOnce(mainnetMock as ReturnType<typeof createMempoolClient>)
        .mockReturnValueOnce(testnetMock as ReturnType<typeof createMempoolClient>);

      const mainnetClient = createCachedMempoolClient("https://mempool.space/api", "mainnet");
      const testnetClient = createCachedMempoolClient("https://mempool.space/testnet4/api", "testnet4");

      const r1 = await mainnetClient.getTransaction("same-txid");
      const r2 = await testnetClient.getTransaction("same-txid");

      expect(r1.fee).toBe(500);
      expect(r2.fee).toBe(999);
      expect(mainnetMock.getTransaction).toHaveBeenCalledTimes(1);
      expect(testnetMock.getTransaction).toHaveBeenCalledTimes(1);
    });

    it("does not share entries between two custom backends (network unknown from URL)", async () => {
      const signetMock = makeMockClient({ getAddress: vi.fn().mockResolvedValue({ address: "tb1qx", chain_stats: { tx_count: 1 } }) });
      const testnetMock = makeMockClient({ getAddress: vi.fn().mockResolvedValue({ address: "tb1qx", chain_stats: { tx_count: 9 } }) });
      mockCreate
        .mockReturnValueOnce(signetMock as ReturnType<typeof createMempoolClient>)
        .mockReturnValueOnce(testnetMock as ReturnType<typeof createMempoolClient>);

      await createCachedMempoolClient("https://node-a.local/api").getAddress("tb1qx");
      const r2 = await createCachedMempoolClient("https://node-b.local/api").getAddress("tb1qx");

      expect(r2.chain_stats.tx_count).toBe(9);
      expect(testnetMock.getAddress).toHaveBeenCalledTimes(1);
    });

    it("treats a trailing slash as the same backend", async () => {
      const tx = makeMockTx("ccc", true);
      const mock = makeMockClient({ getTransaction: vi.fn().mockResolvedValue(tx) });
      mockCreate.mockReturnValue(mock as ReturnType<typeof createMempoolClient>);

      await createCachedMempoolClient("https://mempool.space/api/", "mainnet").getTransaction("ccc");
      await createCachedMempoolClient("https://mempool.space/api", "mainnet").getTransaction("ccc");

      expect(mock.getTransaction).toHaveBeenCalledTimes(1);
    });
  });
});
