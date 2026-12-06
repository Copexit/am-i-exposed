/** btc-signer -> mempool.space-shaped pieces, shared by the PSBT and raw tx parsers. */
import { Address, OutScript, Script, NETWORK, TEST_NETWORK } from "@scure/btc-signer";
import { bytesToHex } from "./hex";
import type { BitcoinNetwork } from "./networks";

export type BtcNetwork = typeof NETWORK;

/** btc-signer OutScript type -> mempool.space scriptpubkey_type */
export const MEMPOOL_SCRIPT_TYPE: Record<string, string> = {
  pk: "p2pk", pkh: "p2pkh", sh: "p2sh", wpkh: "v0_p2wpkh", wsh: "v0_p2wsh", tr: "v1_p2tr", ms: "multisig", p2a: "anchor",
};

/** Rough per-input vsize by prevout type, for transactions that are not signed yet. */
export const INPUT_VSIZE: Record<string, number> = {
  p2pkh: 148,
  p2sh: 91, // assumes P2SH-P2WPKH
  v0_p2wpkh: 68,
  v1_p2tr: 58,
};

export const netFor = (network: BitcoinNetwork): BtcNetwork => (network === "mainnet" ? NETWORK : TEST_NETWORK);

/** Describe an output script the way the mempool.space API does. */
export function describeScript(script: Uint8Array, net: BtcNetwork) {
  const scriptpubkey = bytesToHex(script);
  if (script[0] === 0x6a) {
    return { scriptpubkey, scriptpubkey_type: "op_return", scriptpubkey_address: "" };
  }
  let scriptpubkey_type = "unknown";
  let scriptpubkey_address = "";
  try {
    const decoded = OutScript.decode(script);
    scriptpubkey_type = MEMPOOL_SCRIPT_TYPE[decoded.type] ?? "unknown";
    scriptpubkey_address = Address(net).encode(decoded);
  } catch {
    // Non-standard script or a type without an address (p2pk, bare multisig)
  }
  return { scriptpubkey, scriptpubkey_type, scriptpubkey_address };
}

/**
 * scriptSig pushes as space-separated hex, enough for detectLowRSignatures
 * (it only reads hex items starting with 30). Opcodes are kept as their names.
 */
export function scriptSigAsm(script: Uint8Array | undefined): string {
  if (!script || script.length === 0) return "";
  try {
    return Script.decode(script).map((op) => (op instanceof Uint8Array ? bytesToHex(op) : String(op))).join(" ");
  } catch {
    return "";
  }
}

const OPCODES: Record<number, string> = {};
"NOP VER IF NOTIF VERIF VERNOTIF ELSE ENDIF VERIFY RETURN TOALTSTACK FROMALTSTACK 2DROP 2DUP 3DUP 2OVER 2ROT 2SWAP IFDUP DEPTH DROP DUP NIP OVER PICK ROLL ROT SWAP TUCK CAT SUBSTR LEFT RIGHT SIZE INVERT AND OR XOR EQUAL EQUALVERIFY RESERVED1 RESERVED2 1ADD 1SUB 2MUL 2DIV NEGATE ABS NOT 0NOTEQUAL ADD SUB MUL DIV MOD LSHIFT RSHIFT BOOLAND BOOLOR NUMEQUAL NUMEQUALVERIFY NUMNOTEQUAL LESSTHAN GREATERTHAN LESSTHANOREQUAL GREATERTHANOREQUAL MIN MAX WITHIN RIPEMD160 SHA1 SHA256 HASH160 HASH256 CODESEPARATOR CHECKSIG CHECKSIGVERIFY CHECKMULTISIG CHECKMULTISIGVERIFY NOP1 CLTV CSV NOP4 NOP5 NOP6 NOP7 NOP8 NOP9 NOP10 CHECKSIGADD"
  .split(" ")
  .forEach((name, i) => {
    OPCODES[0x61 + i] = `OP_${name}`;
  });

/**
 * Script ASM in the format of mempool.space / esplora (rust-bitcoin):
 * `OP_PUSHBYTES_20 <hex>`, `OP_PUSHNUM_2`, `OP_0`, `OP_CHECKMULTISIG`...
 * The multisig detector parses inner redeem/witness scripts in this form.
 */
export function scriptAsm(script: Uint8Array | undefined): string {
  if (!script) return "";
  const out: string[] = [];
  for (let i = 0; i < script.length; ) {
    const op = script[i++] ?? 0;
    let len = -1;
    let name: string;
    if (op === 0) name = "OP_0";
    else if (op <= 0x4b) {
      name = `OP_PUSHBYTES_${op}`;
      len = op;
    } else if (op <= 0x4e) {
      const w = op === 0x4c ? 1 : op === 0x4d ? 2 : 4;
      name = `OP_PUSHDATA${w}`;
      if (i + w > script.length) {
        out.push(name, "<unexpected end>");
        break;
      }
      len = 0;
      for (let k = w - 1; k >= 0; k--) len = len * 256 + (script[i + k] ?? 0);
      i += w;
    } else if (op === 0x4f) name = "OP_PUSHNUM_NEG1";
    else if (op === 0x50) name = "OP_RESERVED";
    else if (op <= 0x60) name = `OP_PUSHNUM_${op - 0x50}`;
    else name = OPCODES[op] ?? (op === 0xff ? "OP_INVALIDOPCODE" : `OP_RETURN_${op}`);
    if (len < 0) {
      out.push(name);
      continue;
    }
    if (i + len > script.length) {
      out.push(name, "<push past end>");
      break;
    }
    out.push(name, bytesToHex(script.subarray(i, i + len)));
    i += len;
  }
  return out.join(" ");
}
