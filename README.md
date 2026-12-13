# mbtkernel

**Can [unkernel](https://github.com/pithings/unkernel) run the real Rust `moon` build system + `moonc` toolchain inside a Linux kernel compiled to WebAssembly — and how fast is it?**

👉 **[Live Interactive Browser Demo & Benchmarks](https://bobzhang.github.io/mbtkernel/)** *(Chrome 137+, Firefox 153+, Safari 27+ with WebAssembly JSPI)*

---

## Verdict: Yes — and a hybrid `moonc.wasm` host bridge makes it 1.8×–2.4× faster

1. **Zero-distro Linux boot (~48 ms):** Unmodified Linux `aarch64` `moon` (Rust) and `moonc` (OCaml) only depend on 6 glibc shared libraries (`2.7 MB` total). Mounting them onto `unkernel`'s built-in busybox base skips the 78 MB Debian image completely.
2. **Real Rust `moon` works end-to-end:** `moon build --target wasm-gc`, `moon build --target js`, `moon check`, `moon test`, and `moon run` all run inside the browser or Node.js.
3. **Comparing `moonc` native (`aarch64` in `kwemu` JIT) vs `moonc.wasm` (Host Bridge):**
   - **Native `aarch64` `moonc`** runs unmodified inside `unkernel`'s `kwemu` JIT (`8.0 MB` gzipped). It works, and `kwemu`'s JIT speeds it up by **2.4×–2.8×** over interpreter-only execution.
   - **Host-bridged `moonc.wasm`** (`wasm_of_ocaml`, `1.2 MB` gzipped) lets the real Rust `moon` inside Linux invoke `moonc.wasm` directly on the host V8/browser Wasm-GC engine via an `unkernel` host command. Output files are streamed back through Linux VFS via `tar -xf - -C /` to avoid Linux 9p's 1-second `metatimeout` dcache staleness, keeping `moon test` and incremental builds 100% coherent.

---

## Benchmark Numbers

Measured on Apple Silicon (`darwin-arm64`, Node `v25.8.2`), `unkernel 0.3.0-261211-8c60aa6`, `moon 0.1.20261207`, `moonc v1.0.0-rc2+ca74ebe6d` (median of 3 runs, milliseconds):

### Mini Expression Compiler (`exprlang` — 6 packages, lexer/AST/Pratt parser/closure evaluator/tests)

| Command | Host Native (`darwin-arm64`) | Unkernel + `moonc.wasm` (Host Bridge) | Unkernel + `moonc` Native (`aarch64` JIT) | Unkernel + `moonc` Native (JIT off) | Wasm vs Native JIT |
|---|---:|---:|---:|---:|---:|
| `moon build --target wasm-gc` (cold, 7 tasks) | **153 ms** | **591 ms** *(moonc: 218 ms)* | **1,055 ms** | **2,493 ms** | **1.79× faster** |
| `moon build --target wasm-gc` (warm, 0 tasks) | **22 ms** | **359 ms** *(0 calls)* | **924 ms** | **2,453 ms** | **2.57× faster** |
| `moon build --target js` (cold, 7 tasks) | **153 ms** | **600 ms** *(moonc: 214 ms)* | **1,048 ms** | **2,342 ms** | **1.75× faster** |
| `moon check --target wasm-gc` (cold, 12 calls) | **130 ms** | **694 ms** *(moonc: 256 ms)* | **1,022 ms** | **2,164 ms** | **1.47× faster** |
| `moon run cmd/main --target wasm-gc` (warm) | **29 ms** | **312 ms** | **960 ms** | **550 ms** | **3.08× faster** |
| `moon test --target wasm-gc` (cold, 42 calls) | **220 ms** | **2,356 ms** *(moonc: 1,518 ms)* | **5,558 ms** | **15,546 ms** | **2.36× faster** |

### Hello + Fib (`hello` — 2 packages)

| Command | Host Native (`darwin-arm64`) | Unkernel + `moonc.wasm` (Host Bridge) | Unkernel + `moonc` Native (`aarch64` JIT) | Unkernel + `moonc` Native (JIT off) | Wasm vs Native JIT |
|---|---:|---:|---:|---:|---:|
| `moon build --target wasm-gc` (cold, 3 tasks) | **102 ms** | **466 ms** *(moonc: 123 ms)* | **649 ms** | **1,466 ms** | **1.39× faster** |
| `moon build --target wasm-gc` (warm, 0 tasks) | **20 ms** | **313 ms** *(0 calls)* | **369 ms** | **1,436 ms** | **1.18× faster** |
| `moon build --target js` (cold, 3 tasks) | **97 ms** | **476 ms** *(moonc: 117 ms)* | **601 ms** | **1,280 ms** | **1.26× faster** |
| `moon check --target wasm-gc` (cold, 4 calls) | **81 ms** | **487 ms** *(moonc: 87 ms)* | **546 ms** | **1,011 ms** | **1.12× faster** |
| `moon run cmd/main --target wasm-gc` (warm) | **28 ms** | **360 ms** | **321 ms** | **528 ms** | **0.89×** |
| `moon test --target wasm-gc` (cold, 14 calls) | **154 ms** | **1,032 ms** *(moonc: 519 ms)* | **2,148 ms** | **5,473 ms** | **2.08× faster** |

### Where does the time go?
- On `exprlang`, all 7 `moonc.wasm` invocations combined take **218 ms** (~31 ms per invocation including instantiation).
- The remaining **~350 ms** is the fixed overhead of running the Rust `moon` binary itself on `kwemu` (scanning files, parsing `moon.mod`/`moon.pkg`, hashing, `.moon_db`).
- For `moonrun`, a tiny ~100-line JS host command executes compiled `.wasm` executables and `moon test` drivers directly on the host Wasm-GC engine — eliminating the 38 MB `moonrun` Linux binary completely.

---

## Asset Sizes (GitHub Pages Demo)

| Asset | Compressed Size | Notes |
|---|---:|---|
| `unkernel.wasm` | ~5.0 MB (gz) | Linux 7.3.8 kernel + `kwemu` JIT + busybox |
| `runtime-base.tar.gz` | 5.86 MB | Rust `moon` (`aarch64`) + 6 minimal glibc `.so` files |
| `core-bundle.tar.gz` | 7.52 MB | Prebuilt MoonBit `core` stdlib (`js` + `wasm-gc` release bundles) |
| `moonc.wasm` | ~1.18 MB (gz) | Wasm-GC compiler (`wasm_of_ocaml`) |
| `moonc-aarch64.gz` | 8.00 MB | Native `aarch64` OCaml `moonc` (lazy-loaded only on demand) |

---

## Reproducing Locally

```bash
npm install
npm run bench       # Run full benchmark suite -> bench/results.json
npm run build:site  # Rebuild docs/ static site & tar.gz assets
npm run serve       # Serve docs/ at http://127.0.0.1:4173
```
