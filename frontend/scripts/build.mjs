// Browser bundle for the board: esbuild + Node polyfills that MeshJS's
// dependency tree expects (crypto/stream/events/buffer/process...).
import { build } from "esbuild";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
mkdirSync(join(root, "dist"), { recursive: true });

const polyfills = {
  crypto: "crypto-browserify",
  stream: "stream-browserify",
  events: "events",
  buffer: "buffer",
  process: "process/browser",
  util: "util",
  path: "path-browserify",
  assert: "assert",
  zlib: "browserify-zlib",
  http: "stream-http",
  https: "https-browserify",
  url: "url",
  os: "os-browserify/browser",
  vm: "vm-browserify",
  fs: join(here, "empty-shim.js"),
  net: join(here, "empty-shim.js"),
  tls: join(here, "empty-shim.js"),
  dns: join(here, "empty-shim.js"),
  child_process: join(here, "empty-shim.js"),
};

await build({
  entryPoints: [join(root, "src/main.ts")],
  bundle: true,
  platform: "browser",
  format: "iife",
  outfile: join(root, "dist/bundle.js"),
  alias: polyfills,
  inject: [join(here, "polyfill-shim.js")],
  define: {
    global: "globalThis",
    "process.env.NODE_ENV": '"production"',
  },
  logLevel: "warning",
});

copyFileSync(join(root, "src/index.html"), join(root, "dist/index.html"));
copyFileSync(join(root, "src/styles.css"), join(root, "dist/styles.css"));
console.log("board built -> dist/");
