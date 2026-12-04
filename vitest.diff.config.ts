import { defineConfig } from "vitest/config";

// `npm run test:diff`: the differential suite (Node engine vs Node/Rust engine). Not part of `npm test` / `npm run test:e2e`:
// the entry is test/diff/diff.suite.ts (no `.test.` in the name, so the default include does not match it).
export default defineConfig({
  test: { include: ["test/diff/*.suite.ts"], testTimeout: 600000, hookTimeout: 120000, fileParallelism: false },
});
