import { readFileSync } from "node:fs"

import { defineConfig } from "tsdown"

// The CLI bundle contains Effect, whose license requires its notice in every copy.
const effectLicense = readFileSync("node_modules/effect/LICENSE", "utf8").trim()

const shared = {
  format: "esm",
  platform: "node",
  target: "node22"
} as const

export default defineConfig([
  {
    ...shared,
    entry: ["src/index.ts"],
    dts: true,
    sourcemap: true,
    clean: true
  },
  {
    // Loading Effect from node_modules takes most of the start-up time, so the CLI
    // carries the parts it uses. The library keeps Effect external: callers must
    // share one copy with it.
    ...shared,
    entry: ["src/main.ts"],
    clean: false,
    dts: false,
    deps: { alwaysBundle: [/.*/] },
    banner: {
      js: `#!/usr/bin/env node\n/*!\nThis file includes code from Effect (https://github.com/Effect-TS/effect).\n\n${effectLicense}\n*/`
    }
  }
])
