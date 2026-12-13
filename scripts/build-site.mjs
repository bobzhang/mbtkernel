/**
 * Builds static assets into docs/ for GitHub Pages deployment.
 */

import { buildTar } from "../src/moonc-wasm.mjs";
import {
  mkdirSync,
  copyFileSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import os from "node:os";

const ROOT = new URL("..", import.meta.url).pathname;
const DOCS = join(ROOT, "docs");
const CACHE = join(ROOT, ".cache");

function ensureDir(p) {
  mkdirSync(p, { recursive: true });
}

function mb(bytes) {
  return (bytes / 1048576).toFixed(2) + " MB";
}

function main() {
  ensureDir(join(DOCS, "vendor/unkernel/_chunks"));
  ensureDir(join(DOCS, "assets"));
  ensureDir(join(DOCS, "src"));
  ensureDir(join(DOCS, "data"));

  // Prevent GitHub Pages Jekyll from ignoring _chunks/
  writeFileSync(join(DOCS, ".nojekyll"), "");

  // 1. Copy unkernel browser runtime
  const ukDist = join(ROOT, "node_modules/unkernel/dist");
  copyFileSync(join(ukDist, "web.mjs"), join(DOCS, "vendor/unkernel/web.mjs"));
  copyFileSync(join(ukDist, "_chunks/core.mjs"), join(DOCS, "vendor/unkernel/_chunks/core.mjs"));
  copyFileSync(join(ukDist, "unkernel.wasm"), join(DOCS, "vendor/unkernel/unkernel.wasm"));

  // 2. Copy shared ES modules
  for (const f of ["moonc-wasm.mjs", "moonrun-host.mjs", "projects.mjs", "tar.mjs"]) {
    copyFileSync(join(ROOT, "src", f), join(DOCS, "src", f));
  }

  // 3. Copy benchmark results JSON
  copyFileSync(join(ROOT, "bench/results.json"), join(DOCS, "data/bench-results.json"));

  // 4. Pack runtime-base.tar.gz (minimal glibc 6 .so files + Rust moon aarch64 binary)
  const runtimeEntries = [];
  const glibcDir = join(CACHE, "glibc");
  for (const name of readdirSync(glibcDir)) {
    const full = join(glibcDir, name);
    if (!statSync(full).isFile()) continue;
    runtimeEntries.push({
      path: `glibc/${name}`,
      data: readFileSync(full),
      mode: 0o755,
    });
  }
  runtimeEntries.push({
    path: "bin/moon",
    data: readFileSync(join(CACHE, "aarch64/bin/moon")),
    mode: 0o755,
  });
  const runtimeTarGz = gzipSync(Buffer.from(buildTar(runtimeEntries)), { level: 9 });
  writeFileSync(join(DOCS, "assets/runtime-base.tar.gz"), runtimeTarGz);
  console.log(`assets/runtime-base.tar.gz: ${mb(runtimeTarGz.length)} (${runtimeEntries.length} files)`);

  // 5. Pack core-bundle.tar.gz (minimal MoonBit core for js + wasm-gc targets)
  const coreDir = join(os.homedir(), ".moon/lib/core");
  const coreEntries = [];
  function walkCore(dir, prefix = "") {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      if (rel === ".git" || rel === ".github" || rel === ".vscode" || rel === ".devcontainer") continue;
      const st = statSync(full);
      if (st.isDirectory()) {
        if (
          rel === "_build/native" ||
          rel === "_build/wasm" ||
          rel === "_build/js/debug" ||
          rel === "_build/wasm-gc/debug"
        ) {
          continue;
        }
        walkCore(full, rel);
      } else if (st.isFile()) {
        const keep =
          rel === "moon.mod" ||
          rel.endsWith("/moon.pkg") ||
          rel === "moon.pkg" ||
          rel === "_build/index.json" ||
          rel === "_build/packages.json" ||
          rel.startsWith("_build/js/release/bundle/") ||
          rel.startsWith("_build/wasm-gc/release/bundle/");
        if (!keep) continue;
        coreEntries.push({ path: rel, data: readFileSync(full), mode: 0o644 });
      }
    }
  }
  walkCore(coreDir);
  const coreTarGz = gzipSync(Buffer.from(buildTar(coreEntries)), { level: 9 });
  writeFileSync(join(DOCS, "assets/core-bundle.tar.gz"), coreTarGz);
  console.log(`assets/core-bundle.tar.gz: ${mb(coreTarGz.length)} (${coreEntries.length} files)`);

  // 6. Copy moonc.wasm (Wasm-GC compiler)
  const mooncWasmSrc = join(CACHE, "wasm/moonc.assets/code-df0a323afe8040a8b82b.wasm");
  copyFileSync(mooncWasmSrc, join(DOCS, "assets/moonc.wasm"));
  const mooncWasmRaw = statSync(join(DOCS, "assets/moonc.wasm")).size;
  console.log(`assets/moonc.wasm: ${mb(mooncWasmRaw)} raw (~${mb(gzipSync(readFileSync(mooncWasmSrc)).length)} gz)`);

  // 7. Pack moonc-aarch64.gz (lazy-loaded ONLY when user tests native aarch64 moonc in browser!)
  const mooncNativeSrc = join(CACHE, "moonc.stripped");
  const mooncNativeGz = gzipSync(readFileSync(mooncNativeSrc), { level: 9 });
  writeFileSync(join(DOCS, "assets/moonc-aarch64.gz"), mooncNativeGz);
  console.log(`assets/moonc-aarch64.gz: ${mb(mooncNativeGz.length)} (lazy-loaded on demand)`);

  // 8. Save asset manifest for UI display
  const ukWasmRaw = statSync(join(DOCS, "vendor/unkernel/unkernel.wasm")).size;
  const ukWasmGz = gzipSync(readFileSync(join(DOCS, "vendor/unkernel/unkernel.wasm"))).length;
  const manifest = {
    unkernelWasmRaw: ukWasmRaw,
    unkernelWasmGz: ukWasmGz,
    runtimeBaseGz: runtimeTarGz.length,
    coreBundleGz: coreTarGz.length,
    mooncWasmRaw: mooncWasmRaw,
    mooncWasmGz: gzipSync(readFileSync(mooncWasmSrc)).length,
    mooncNativeGz: mooncNativeGz.length,
    mooncNativeRaw: statSync(mooncNativeSrc).size,
  };
  writeFileSync(join(DOCS, "data/assets-manifest.json"), JSON.stringify(manifest, null, 2));
  console.log("Manifest:", manifest);
}

main();
