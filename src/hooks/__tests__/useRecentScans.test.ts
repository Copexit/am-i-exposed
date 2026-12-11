// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useRecentScans } from "../useRecentScans";
import { enableLock } from "../walletVault";

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});

describe("useRecentScans", () => {
  // A locked wallet's txids and addresses (opened from its lists) stay out of clear history
  it("records nothing while the wallet lock is on", async () => {
    expect(await enableLock("correct horse")).toBe(true);
    const { result } = renderHook(() => useRecentScans());
    act(() => { result.current.addScan({ input: "abc123", type: "txid", grade: "B", score: 78 }); });
    expect(result.current.scans).toHaveLength(0);
    expect(localStorage.getItem("recent-scans")).toBeNull();
  }, 30_000);

  it("starts with empty scans", () => {
    const { result } = renderHook(() => useRecentScans());
    expect(result.current.scans).toHaveLength(0);
  });

  it("adds a scan", () => {
    const { result } = renderHook(() => useRecentScans());
    act(() => {
      result.current.addScan({
        input: "abc123",
        type: "txid",
        grade: "B",
        score: 78,
      });
    });
    expect(result.current.scans).toHaveLength(1);
    expect(result.current.scans[0]?.input).toBe("abc123");
  });

  it("caps at 5 recent scans", () => {
    const { result } = renderHook(() => useRecentScans());
    act(() => {
      for (let i = 0; i < 7; i++) {
        result.current.addScan({
          input: `tx${i}`,
          type: "txid",
          grade: "B",
          score: 70 + i,
        });
      }
    });
    expect(result.current.scans).toHaveLength(5);
    // Most recent should be first
    expect(result.current.scans[0]?.input).toBe("tx6");
  });

  it("clears all scans", () => {
    const { result } = renderHook(() => useRecentScans());
    act(() => {
      result.current.addScan({ input: "tx1", type: "txid", grade: "B", score: 80 });
    });
    expect(result.current.scans).toHaveLength(1);

    act(() => {
      result.current.clearScans();
    });
    expect(result.current.scans).toHaveLength(0);
  });

  it("uses localStorage for cross-tab sync", () => {
    const { result } = renderHook(() => useRecentScans());
    act(() => {
      result.current.addScan({ input: "tx1", type: "txid", grade: "B", score: 80 });
    });
    expect(localStorage.getItem("recent-scans")).toBeTruthy();
  });

  it("deduplicates on re-add", () => {
    const { result } = renderHook(() => useRecentScans());
    act(() => {
      result.current.addScan({ input: "tx1", type: "txid", grade: "B", score: 80 });
      result.current.addScan({ input: "tx2", type: "txid", grade: "C", score: 55 });
    });

    act(() => {
      result.current.addScan({ input: "tx1", type: "txid", grade: "A+", score: 95 });
    });
    expect(result.current.scans).toHaveLength(2);
    expect(result.current.scans[0]?.input).toBe("tx1");
    expect(result.current.scans[0]?.grade).toBe("A+");
  });

  it("drops truncated PSBT entries saved by older versions", async () => {
    localStorage.setItem("recent-scans", JSON.stringify([
      { input: "cHNidP8BAHECAAAAAXqm...", type: "txid", grade: "C", score: 60, timestamp: 1 },
      { input: "a".repeat(64), type: "txid", grade: "B", score: 78, timestamp: 2 },
    ]));
    const { useRecentScans: fresh } = await import("../useRecentScans");
    const { result } = renderHook(() => fresh());
    expect(result.current.scans.map((s) => s.input)).toEqual(["a".repeat(64)]);
    // Removed from storage, not just hidden
    expect(localStorage.getItem("recent-scans")).not.toContain("cHNidP");
    expect(localStorage.getItem("recent-scans")).toContain("a".repeat(64));
  });
});
