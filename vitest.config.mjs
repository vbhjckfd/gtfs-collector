import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const LODA_TESTS = "test/loda.test.js";

// One project per deployed worker: each runs against its own wrangler.toml environment.
const project = (name, environment, test) => ({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.toml", environment } })],
  test: { name, ...test },
});

export default defineConfig({
  test: {
    projects: [
      project("lviv", undefined, { include: ["test/**/*.test.js"], exclude: [LODA_TESTS] }),
      project("loda", "loda", { include: [LODA_TESTS] }),
    ],
  },
});
