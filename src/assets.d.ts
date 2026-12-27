// Binary assets imported as Data modules (see the `rules` block in wrangler.jsonc).
declare module "*.woff2" {
  const bytes: ArrayBuffer;
  export default bytes;
}
