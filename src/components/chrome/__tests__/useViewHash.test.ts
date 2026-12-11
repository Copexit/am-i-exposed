// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useViewHash } from "../useLocationHash";
import { setHash } from "@/lib/hash-nav";

afterEach(() => window.history.replaceState(null, "", "/"));

describe("useViewHash", () => {
  it("keeps the shown hash while #connect is open over it", () => {
    window.history.replaceState(null, "", `/#tx=${"a".repeat(64)}`);
    const { result } = renderHook(() => useViewHash());
    expect(result.current).toBe(`#tx=${"a".repeat(64)}`);
    act(() => { setHash("connect"); });
    expect(result.current).toBe(`#tx=${"a".repeat(64)}`);
    act(() => { setHash("connect=jade"); });
    expect(result.current).toBe(`#tx=${"a".repeat(64)}`);
    act(() => { setHash("addr=bc1qexample"); });
    expect(result.current).toBe("#addr=bc1qexample");
  });
});
