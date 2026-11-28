import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["test/e2e/playback.test.ts"], testTimeout: 60000, hookTimeout: 60000 },
});
