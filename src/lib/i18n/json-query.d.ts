// Locale JSON split at build time (src/lib/i18n/split-strings-loader.cjs)
declare module "*common.json?core" {
  const strings: Record<string, string>;
  export default strings;
}
declare module "*common.json?late" {
  const strings: Record<string, string>;
  export default strings;
}
