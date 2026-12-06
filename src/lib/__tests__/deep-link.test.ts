import { describe, it, expect } from "vitest";
import { deepLinkHash } from "../deep-link";

const TXID = "a".repeat(64);
const ADDR = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";
const TADDR = "tb1qk0vmwuzrxqc6u3calwefye203jtndmdxp5ugpr";

describe("deepLinkHash", () => {
  it("opens a tx or an address scan", () => {
    expect(deepLinkHash(`am-i-exposed://tx/${TXID.toUpperCase()}`, false)).toBe(`tx=${TXID}`);
    expect(deepLinkHash(`am-i-exposed://address/${ADDR}/`, false)).toBe(`addr=${ADDR}`);
    expect(deepLinkHash(`am-i-exposed://address/${TADDR}`, false)).toBe(`addr=${TADDR}`);
  });

  it("rejects malformed values and other routes", () => {
    expect(deepLinkHash("am-i-exposed://tx/abc", false)).toBeNull();
    expect(deepLinkHash(`am-i-exposed://address/${ADDR.slice(0, -1)}x`, false)).toBeNull(); // bad checksum
    expect(deepLinkHash(`am-i-exposed://xpub/${TXID}`, false)).toBeNull();
    expect(deepLinkHash(`am-i-exposed://tx/${TXID}/extra`, false)).toBeNull();
    expect(deepLinkHash(`https://am-i.exposed/#tx=${TXID}`, true)).toBeNull();
  });

  it("bitcoin: only with the handler switched on", () => {
    const uri = `bitcoin:${ADDR.toUpperCase()}?amount=0.1&label=x`;
    expect(deepLinkHash(uri, false)).toBeNull();
    expect(deepLinkHash(uri, true)).toBe(`check=${ADDR}`);
    expect(deepLinkHash("bitcoin:?lightning=lnbc1", true)).toBeNull();
    expect(deepLinkHash("bitcoin:notanaddress", true)).toBeNull();
  });
});
