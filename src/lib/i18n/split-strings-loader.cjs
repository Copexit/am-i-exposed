// Turbopack loader (rules in next.config.ts): splits a locale JSON by key prefix at build time.
// late: false keeps the keys without those prefixes, late: true keeps only those keys.
module.exports = function splitStrings(source) {
  const { prefixes, late } = this.getOptions();
  const entries = Object.entries(JSON.parse(source)).filter(([k]) => prefixes.some((p) => k.startsWith(p)) === late);
  return JSON.stringify(Object.fromEntries(entries));
};
