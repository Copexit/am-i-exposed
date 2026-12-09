// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import React from "react";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts?.defaultValue as string) ?? key,
  }),
}));
vi.mock("@/context/NetworkContext", () => ({ useNetwork: () => ({ network: "mainnet" }) }));
const copy = vi.hoisted(() => vi.fn(async () => true));
vi.mock("@/lib/clipboard", () => ({ copyToClipboard: copy }));

import { ExportButton } from "../ExportButton";

afterEach(() => { cleanup(); copy.mockClear(); location.hash = ""; });

describe("ExportButton", () => {
  it("report link has no pj", async () => {
    const id = "a".repeat(64);
    location.hash = `#tx=${id}&pj=1:sr:rs`;
    render(<ExportButton targetId="x" />);
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() => expect(copy).toHaveBeenCalled());
    const text = (copy.mock.calls[0] as unknown as [string])[0];
    expect(text).toContain(`#tx=${id}`);
    expect(text).not.toContain("pj=");
  });
});
