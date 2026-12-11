// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { createRef } from "react";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (k: string, o?: { defaultValue?: string }) => o?.defaultValue ?? k }) }));
vi.mock("@/components/AddressInput", () => ({ AddressInput: () => null }));
vi.mock("@/components/ScanHistory", () => ({ ScanHistory: () => null }));
vi.mock("../SupportCard", () => ({ SupportCard: () => null }));

import { NativeHome } from "../NativeHome";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const props = {
  onSubmit: vi.fn(), inputRef: createRef<HTMLInputElement>(), scans: [], bookmarks: [],
  onClearScans: vi.fn(), onRemoveBookmark: vi.fn(), onClearBookmarks: vi.fn(),
};

describe("NativeHome", () => {
  it("renders and dismisses the connect card when storage throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("denied"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("denied"); });
    render(<NativeHome {...props} />);
    expect(screen.getByText("Connect a wallet", { selector: "h2" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("Connect a wallet", { selector: "h2" })).toBeNull();
  });
});
