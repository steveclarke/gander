import { configDefaults, defineConfig } from "vitest/config";
import vue from "@vitejs/plugin-vue";

export default defineConfig({
  plugins: [vue()],
  test: {
    setupFiles: ["./test/setup-git-env.ts"],
    // Real Git subprocesses can exceed the default on busy Windows CI runners.
    ...(process.platform === "win32" ? { testTimeout: 20_000, hookTimeout: 20_000 } : {}),
    exclude: [
      ...configDefaults.exclude,
      "packages/app/e2e/**",
      // These scripts administer the Unix dev stack and release/deploy hosts.
      ...(process.platform === "win32" ? ["bin/{deploy,dev,fix-config,mcp,release,worktree}.test.ts"] : []),
    ],
  },
});
