// Bundles the Lambda handlers (and the AWS SDK clients they use) into ES modules in
// server/lambda-dist/: index.mjs (API) and worker.mjs (scheduled job worker).
// `sam deploy` uploads that folder.
import { build } from "esbuild";
import { rmSync } from "node:fs";

rmSync("lambda-dist", { recursive: true, force: true });

await build({
  entryPoints: { index: "src/lambda/handler.ts", worker: "src/lambda/worker.ts" },
  outdir: "lambda-dist",
  entryNames: "[name]",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  minify: true,
  sourcemap: true,
  // Some bundled CommonJS dependencies call require() / use __dirname.
  banner: {
    js: [
      'import { createRequire as __cr } from "node:module";',
      'import { fileURLToPath as __fu } from "node:url";',
      'import { dirname as __dn } from "node:path";',
      "const require = __cr(import.meta.url);",
      "const __filename = __fu(import.meta.url);",
      "const __dirname = __dn(__filename);",
    ].join("\n"),
  },
  logLevel: "info",
});
