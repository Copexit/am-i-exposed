// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent, act } from "@testing-library/react";

vi.mock("@/context/NetworkContext", () => ({ useNetwork: () => ({ network: "mainnet" }) }));
vi.mock("@/hooks/useTheme", () => ({ useTheme: () => ({ theme: "dark" }) }));
vi.mock("@/hooks/useAddressAutocomplete", () => ({
  useAddressAutocomplete: () => ({
    suggestions: [], selectedIndex: -1, isOpen: false,
    fetchSuggestions: vi.fn(), close: vi.fn(), selectIndex: vi.fn(), moveSelection: vi.fn(), getSelected: vi.fn(),
  }),
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (k: string, o?: { defaultValue?: string }) => o?.defaultValue ?? k }) }));

import { AddressInput } from "../AddressInput";

const ID = "ab".repeat(32);
const link = (id: string) => `https://mempool.space/tx/${id}#pj=1:sr:rs`;

function setup() {
  const onSubmit = vi.fn();
  const utils = render(<AddressInput onSubmit={onSubmit} isLoading={false} />);
  const input = utils.container.querySelector("input[type=text]") as HTMLInputElement;
  return { onSubmit, input, form: input.closest("form")! };
}
const paste = (input: HTMLInputElement, text: string) =>
  fireEvent.paste(input, { clipboardData: { getData: () => text } });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("AddressInput payjoin claim", () => {
  it("paste of a Bull link submits with pj after 300 ms", () => {
    const { onSubmit, input } = setup();
    paste(input, link(ID));
    expect(onSubmit).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(300); });
    expect(onSubmit).toHaveBeenCalledWith(ID, { pj: "1:sr:rs" });
  });
  it("Enter after that submit carries no pj", () => {
    const { onSubmit, input, form } = setup();
    paste(input, link(ID));
    act(() => { vi.advanceTimersByTime(300); });
    fireEvent.submit(form);
    expect(onSubmit).toHaveBeenLastCalledWith(ID, undefined);
  });
  it("typing after a paste clears the pending claim", () => {
    const { onSubmit, input, form } = setup();
    paste(input, link(ID));
    fireEvent.change(input, { target: { value: ID.slice(0, -1) } });
    fireEvent.change(input, { target: { value: ID } });
    fireEvent.submit(form);
    expect(onSubmit).toHaveBeenLastCalledWith(ID, undefined);
  });
  it("uppercase txid in the link still matches", () => {
    const { onSubmit, input } = setup();
    paste(input, link(ID.toUpperCase()));
    act(() => { vi.advanceTimersByTime(300); });
    expect(onSubmit).toHaveBeenCalledWith(ID.toUpperCase(), { pj: "1:sr:rs" });
  });
  it("typed Bull link + Enter submits with pj", () => {
    const { onSubmit, input, form } = setup();
    fireEvent.change(input, { target: { value: link(ID) } });
    fireEvent.submit(form);
    expect(onSubmit).toHaveBeenCalledWith(ID, { pj: "1:sr:rs" });
  });
});
