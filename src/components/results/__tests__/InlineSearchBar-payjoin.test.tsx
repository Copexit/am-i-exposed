// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { render, fireEvent } from "@testing-library/react";

vi.mock("@/context/NetworkContext", () => ({ useNetwork: () => ({ network: "mainnet" }) }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (k: string, o?: { defaultValue?: string }) => o?.defaultValue ?? k }) }));

import { InlineSearchBar } from "../InlineSearchBar";

const ID = "ab".repeat(32);

function submit(text: string) {
  const onScan = vi.fn();
  const { getByRole } = render(<InlineSearchBar onScan={onScan} />);
  const input = getByRole("textbox");
  fireEvent.change(input, { target: { value: text } });
  fireEvent.submit(input.closest("form")!);
  return onScan;
}

describe("InlineSearchBar payjoin claim", () => {
  it("submit of a Bull link passes pj", () => {
    expect(submit(`https://mempool.space/tx/${ID}#pj=1:sr:rs`)).toHaveBeenCalledWith(ID, { pj: "1:sr:rs" });
  });
  it("submit of a plain txid passes no options", () => {
    expect(submit(ID)).toHaveBeenCalledWith(ID, undefined);
  });
});
