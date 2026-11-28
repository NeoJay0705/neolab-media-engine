import { configDefaults, defineConfig } from "vitest/config";

// `npm test` excludes the browser e2e test; run it with `npm run test:e2e`.
export default defineConfig({
  test: { exclude: [...configDefaults.exclude, "test/e2e/**"] },
});
