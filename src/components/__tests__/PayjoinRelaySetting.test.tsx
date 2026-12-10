// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (k: string, o?: { defaultValue?: string }) => o?.defaultValue ?? k }) }));

import { PayjoinRelaySetting } from "../settings/PayjoinRelaySetting";
import { customRelay } from "@/lib/payjoin/relays";

afterEach(() => { cleanup(); localStorage.clear(); });

describe("PayjoinRelaySetting", () => {
  it("stores a valid https relay, refuses http, and clears to the built-in relays", () => {
    render(<PayjoinRelaySetting />);
    const input = screen.getByLabelText("Payjoin relay");
    fireEvent.change(input, { target: { value: "http://relay.example.org" } });
    fireEvent.blur(input);
    expect(screen.getByText("Enter an https:// address.")).toBeTruthy();
    expect(customRelay()).toBeNull();
    fireEvent.change(input, { target: { value: " https://relay.example.org " } });
    fireEvent.blur(input);
    expect(customRelay()).toBe("https://relay.example.org");
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);
    expect(customRelay()).toBeNull();
  });
});
