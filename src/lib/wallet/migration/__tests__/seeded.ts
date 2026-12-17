/** Seeded LCG random source `(n) => integer in [0, n)`: the same draws every run */
export function seeded(seed = 42) {
  let s = seed >>> 0;
  const next = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 0x100000000; };
  return (n: number) => Math.floor(next() * n);
}
