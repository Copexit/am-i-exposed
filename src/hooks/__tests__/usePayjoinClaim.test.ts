// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { usePayjoinClaim } from "../usePayjoinClaim";

const A = "a".repeat(64);
const B = "b".repeat(64);

/** Sets the hash the way a navigation does: fires hashchange. */
function navigate(hash: string) {
  act(() => {
    history.replaceState(null, "", "#" + hash);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
}

beforeEach(() => history.replaceState(null, "", "/"));

describe("usePayjoinClaim", () => {
  it("reads a valid claim for the matching txid", () => {
    history.replaceState(null, "", `#tx=${A}&pj=1:sr:rs`);
    const { result } = renderHook(() => usePayjoinClaim(A, 2, 2));
    expect(result.current.claim).toEqual({ inputs: ["s", "r"], outputs: ["r", "s"] });
    expect(result.current.invalid).toBe(false);
  });

  it("ignores pj when the hash tx is another txid", () => {
    history.replaceState(null, "", `#tx=${B}&pj=1:sr:rs`);
    const { result } = renderHook(() => usePayjoinClaim(A, 2, 2));
    expect(result.current.claim).toBeNull();
    expect(result.current.invalid).toBe(false);
  });

  it("invalid when counts do not match", () => {
    history.replaceState(null, "", `#tx=${A}&pj=1:sr:rs`);
    const { result } = renderHook(() => usePayjoinClaim(A, 3, 2));
    expect(result.current.claim).toBeNull();
    expect(result.current.invalid).toBe(true);
  });

  it("an uppercase txid in the hash still matches", () => {
    history.replaceState(null, "", `#tx=${A.toUpperCase()}&pj=1:sr:rs`);
    const { result } = renderHook(() => usePayjoinClaim(A, 2, 2));
    expect(result.current.claim).toEqual({ inputs: ["s", "r"], outputs: ["r", "s"] });
  });

  it("re-reads when txid changes", () => {
    history.replaceState(null, "", `#tx=${A}&pj=1:sr:rs`);
    const { result, rerender } = renderHook(({ id }) => usePayjoinClaim(id, 2, 2), { initialProps: { id: B } });
    expect(result.current.claim).toBeNull();
    rerender({ id: A });
    expect(result.current.claim).not.toBeNull();
  });

  it("same txid, hashchange adds pj → claim appears", () => {
    history.replaceState(null, "", `#tx=${A}`);
    const { result } = renderHook(() => usePayjoinClaim(A, 2, 2));
    expect(result.current.claim).toBeNull();
    navigate(`tx=${A}&pj=1:sr:rs`);
    expect(result.current.claim).not.toBeNull();
  });

  it("same txid, hashchange removes pj (Back) → claim gone", () => {
    history.replaceState(null, "", `#tx=${A}&pj=1:sr:rs`);
    const { result } = renderHook(() => usePayjoinClaim(A, 2, 2));
    expect(result.current.claim).not.toBeNull();
    navigate(`tx=${A}`);
    expect(result.current.claim).toBeNull();
  });

  it("hide() removes pj with replaceState and fires no hashchange", () => {
    history.replaceState(null, "", `#tx=${A}&pj=1:sr:rs&x=1`);
    const onHash = vi.fn();
    window.addEventListener("hashchange", onHash);
    const replace = vi.spyOn(history, "replaceState");
    const { result } = renderHook(() => usePayjoinClaim(A, 2, 2));
    act(() => result.current.hide());
    expect(result.current.claim).toBeNull();
    expect(location.hash).toBe(`#tx=${A}&x=1`);
    expect(replace).toHaveBeenCalledTimes(1);
    expect(onHash).not.toHaveBeenCalled();
    window.removeEventListener("hashchange", onHash);
    replace.mockRestore();
  });
});
