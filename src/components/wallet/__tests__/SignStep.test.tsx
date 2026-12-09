// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, o: Record<string, unknown> = {}) => (typeof o.defaultValue === "string" ? o.defaultValue : k) }),
}));
vi.mock("@/components/InputExtras", () => ({ InputExtras: () => null }));

import { SignStep, type Built } from "../sign/SignStep";

afterEach(cleanup);

const built = {
  psbt: new Uint8Array([1, 2, 3]),
  draft: { fee: 100, outputs: [{ address: "tb1qdefault", value: 5 }] },
  changeIndex: null, changeAddr: null,
} as unknown as Built;
const base = { built, amount: 5, network: "signet" as const, onExported: () => {}, onSigned: () => {} };

describe("SignStep optional props", () => {
  it("a rejecting custom check shows its diffs", () => {
    render(<SignStep {...base} check={() => ({ ok: false, diffs: ["Extra input is not allowed"] })} />);
    fireEvent.change(screen.getByTestId("psbt-signed-input"), { target: { value: "abc" } });
    fireEvent.click(screen.getByTestId("psbt-check"));
    expect(screen.getByTestId("psbt-mismatch").textContent).toContain("Extra input is not allowed");
  });

  it("deviceLines replace the default one-output block", () => {
    render(<SignStep {...base} deviceLines={<p>custom lines</p>} />);
    expect(screen.getByText("custom lines")).toBeTruthy();
    expect(screen.queryByText("tb1qdefault")).toBeNull();
  });
});
