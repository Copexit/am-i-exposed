/**
 * Parity vectors for the entity lookup: the TypeScript readers (this test) and
 * the Rust readers of the native apps (src-tauri/src/entity.rs, `cargo test`)
 * must give the same answers on the shipped data in public/data.
 *
 * After an entity data update, regenerate: UPDATE_ENTITY_VECTORS=1 pnpm vitest run entity-vectors
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import entityData from "@/data/entities.json";
import {
  configureDataLoader,
  getFilter,
  loadEntityFilter,
  loadFullEntityFilter,
  lookupEntityCategory,
  lookupEntityName,
} from "../filter-loader";

type Expected = { name: string | null; category: string | null } | null;
type Vectors = Record<"core" | "full", Record<string, Expected>>;

const VECTORS = join(__dirname, "entity-vectors.json");
const DATA = join(__dirname, "../../../../../public/data");

configureDataLoader({
  fetchFn: async (path) => {
    const b = readFileSync(join(DATA, path.replace("/data/", "")));
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  },
});

function lookup(address: string): Expected {
  if (!getFilter()?.has(address)) return null;
  return { name: lookupEntityName(address), category: lookupEntityCategory(address) };
}

/** Candidate addresses: entity samples, made-up non-matches, and Bloom-only hits. */
function candidates(): string[] {
  const samples = (entityData.entities as Array<{ sampleAddresses?: string[] }>)
    .flatMap((e) => e.sampleAddresses?.slice(0, 1) ?? [])
    .slice(0, 40);
  const fake = Array.from({ length: 10 }, (_, i) => `bc1qvectornomatch${String(i).padStart(24, "0")}`);
  // Upper-case bech32 must normalize like lower-case
  const upper = samples.filter((a) => a.startsWith("bc1")).slice(0, 3).map((a) => a.toUpperCase());
  return [...samples, ...upper, ...fake];
}

/** Deterministic strings the overflow Bloom accepts but the index does not (name null). */
function bloomOnly(): string[] {
  const out: string[] = [];
  for (let i = 0; out.length < 3 && i < 200_000; i++) {
    const a = `1Vector${i}`;
    const m = lookup(a);
    if (m && m.name === null) out.push(a);
  }
  return out;
}

describe("entity lookup parity vectors", () => {
  it("core and full data give the recorded answers", async () => {
    const update = process.env.UPDATE_ENTITY_VECTORS === "1";
    let vectors: Vectors = update ? { core: {}, full: {} } : JSON.parse(readFileSync(VECTORS, "utf8"));

    await loadEntityFilter();
    const core = update ? candidates() : Object.keys(vectors.core);
    const coreGot = Object.fromEntries(core.map((a) => [a, lookup(a)]));

    await loadFullEntityFilter();
    const full = update ? [...candidates(), ...bloomOnly()] : Object.keys(vectors.full);
    const fullGot = Object.fromEntries(full.map((a) => [a, lookup(a)]));

    if (update) {
      vectors = { core: coreGot, full: fullGot };
      writeFileSync(VECTORS, JSON.stringify(vectors, null, 2) + "\n");
    }
    expect(coreGot).toEqual(vectors.core);
    expect(fullGot).toEqual(vectors.full);
    // The vectors must exercise matches, non-matches and Bloom-only matches
    expect(Object.values(fullGot).some((m) => m?.name === null)).toBe(true);
    expect(Object.values(coreGot).some((m) => m === null)).toBe(true);
    expect(Object.values(coreGot).some((m) => m?.name)).toBe(true);
  }, 60_000);
});
