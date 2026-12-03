import { defineConfig } from "vite";

// Tauri 開發模式固定使用 1420 port
export default defineConfig({
  clearScreen: false,
  server: { port: 1420, strictPort: true, watch: { ignored: ["**/src-tauri/**"] } },
  // 舊款 Intel Mac 版（macOS 10.15）設 BUILD_TARGET=safari13，把新語法轉成舊版 Safari 也能執行的寫法
  build: { target: process.env.BUILD_TARGET || "es2022" },
});
