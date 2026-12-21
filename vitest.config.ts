import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: { "@": root },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.{ts,tsx}"],
    setupFiles: ["./tests/setup.ts"],
    // 性能门（P-01..P-05）用 p95 毫秒阈值度量渲染延迟；并行跑多个测试文件会引入
    // 与产品无关的 CPU 争用。串行执行测试文件（文件内仍并发）让门槛稳定可复现。
    fileParallelism: false,
  },
});
