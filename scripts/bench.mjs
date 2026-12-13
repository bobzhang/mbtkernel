/**
 * Comprehensive MoonBit on unkernel benchmark suite.
 * Compares:
 *   1. host-native          : macOS arm64 native moon + native moonc + native moonrun
 *   2. unkernel-wasm-bridge : Rust moon (aarch64 in unkernel) + moonc.wasm (host V8 Wasm-GC)
 *   3. unkernel-native-jit  : Rust moon (aarch64) + OCaml moonc (aarch64) in unkernel (kwemu JIT)
 *   4. unkernel-native-nojit: Rust moon (aarch64) + OCaml moonc (aarch64) in unkernel (JIT off)
 */

import { createKernel, MemoryFs, nodeFs } from "unkernel/node";
import { compileMooncModule, runMooncWasm, MountRouter, buildTar } from "../src/moonc-wasm.mjs";
import { runMoonrunHost } from "../src/moonrun-host.mjs";
import { SMALL_PROJECT, MEDIUM_PROJECT } from "../src/projects.mjs";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  statSync,
  rmSync,
  chmodSync,
} from "node:fs";
import { dirname, join } from "node:path";
import os from "node:os";

const ROOT = new URL("..", import.meta.url).pathname;
const CACHE = join(ROOT, ".cache");
const RUNS = 3;

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function loadDirToMemoryFs(fs, hostDir, prefix = "", filter = () => true) {
  for (const name of readdirSync(hostDir)) {
    const full = join(hostDir, name);
    const rel = prefix + "/" + name;
    if (!filter(rel)) continue;
    const st = statSync(full);
    if (st.isDirectory()) {
      fs.mkdirp(rel);
      loadDirToMemoryFs(fs, full, rel, filter);
    } else if (st.isFile()) {
      fs.writeFile(rel, readFileSync(full), { mode: st.mode & 0o777 });
    }
  }
}

function writeProjectToHost(dir, project) {
  rmSync(dir, { recursive: true, force: true });
  for (const [rel, content] of Object.entries(project.files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

function writeProjectToMemFs(fs, project) {
  // Clear existing files
  for (const name of fs.list("/")) {
    fs.rm("/" + name, { recursive: true, force: true });
  }
  for (const [rel, content] of Object.entries(project.files)) {
    fs.writeFile("/" + rel, content);
  }
}

async function benchHostNative(project) {
  const dir = `/tmp/mbtkernel-bench-host-${project.id}`;
  const metrics = {
    buildWasmGc: [],
    warmBuildWasmGc: [],
    buildJs: [],
    testWasmGc: [],
    runWasmGc: [],
    checkWasmGc: [],
  };

  for (let i = 0; i < RUNS; i++) {
    writeProjectToHost(dir, project);
    let t = performance.now();
    execFileSync("moon", ["build", "--target", "wasm-gc"], { cwd: dir, stdio: "pipe" });
    metrics.buildWasmGc.push(performance.now() - t);

    t = performance.now();
    execFileSync("moon", ["build", "--target", "wasm-gc"], { cwd: dir, stdio: "pipe" });
    metrics.warmBuildWasmGc.push(performance.now() - t);

    t = performance.now();
    execFileSync("moon", ["run", "cmd/main", "--target", "wasm-gc"], { cwd: dir, stdio: "pipe" });
    metrics.runWasmGc.push(performance.now() - t);

    rmSync(join(dir, "_build"), { recursive: true, force: true });
    t = performance.now();
    execFileSync("moon", ["build", "--target", "js"], { cwd: dir, stdio: "pipe" });
    metrics.buildJs.push(performance.now() - t);

    rmSync(join(dir, "_build"), { recursive: true, force: true });
    t = performance.now();
    execFileSync("moon", ["test", "--target", "wasm-gc"], { cwd: dir, stdio: "pipe" });
    metrics.testWasmGc.push(performance.now() - t);

    rmSync(join(dir, "_build"), { recursive: true, force: true });
    t = performance.now();
    execFileSync("moon", ["check", "--target", "wasm-gc"], { cwd: dir, stdio: "pipe" });
    metrics.checkWasmGc.push(performance.now() - t);
  }

  return Object.fromEntries(
    Object.entries(metrics).map(([k, v]) => [k, Math.round(median(v))])
  );
}

async function createUnkernelVm({ mode, jit = true, coreFs, mooncModule, project }) {
  const workFs = new MemoryFs();
  writeProjectToMemFs(workFs, project);
  const tmpFs = new MemoryFs();
  const router = new MountRouter({
    "/work": workFs,
    "/root/.moon/lib/core": coreFs,
    "/mnt/tmp": tmpFs,
  });

  let mooncTimeMs = 0;
  let mooncCount = 0;

  const commands = {
    moonrun: async (ctx) => {
      const res = await runMoonrunHost({ args: [...ctx.args], cwd: ctx.cwd, router });
      if (res.stdout) {
        const w = ctx.stdout.getWriter();
        await w.write(res.stdout);
        w.releaseLock();
      }
      if (res.stderr) {
        const w = ctx.stderr.getWriter();
        await w.write(res.stderr);
        w.releaseLock();
      }
      return res.exitCode;
    },
  };

  if (mode === "wasm-bridge") {
    commands.moonc_bridge = async (ctx) => {
      const [id, ...realArgs] = ctx.args;
      const res = await runMooncWasm(mooncModule, {
        args: realArgs,
        cwd: ctx.cwd,
        env: ctx.env,
        router,
        captureWrites: true,
      });
      mooncTimeMs += res.durationMs;
      mooncCount++;

      const tarEntries = [];
      for (const [absPath, data] of res.writtenFiles.entries()) {
        tarEntries.push({ path: absPath.replace(/^\/+/, ""), data });
      }
      tarEntries.push({ path: `tmp/mc_${id}.out`, data: res.stdout });
      tarEntries.push({ path: `tmp/mc_${id}.err`, data: res.stderr });
      tarEntries.push({ path: `tmp/mc_${id}.rc`, data: String(res.exitCode) });

      const tarBytes = buildTar(tarEntries);
      const w = ctx.stdout.getWriter();
      await w.write(tarBytes);
      w.releaseLock();
      return 0;
    };
  }

  const tBoot = performance.now();
  const vm = await createKernel({
    mem: 512,
    jit,
    mounts: {
      "/mnt/glibc": nodeFs(join(CACHE, "glibc")),
      "/mnt/moonbin": nodeFs(join(CACHE, "aarch64/bin")),
      "/root/.moon/lib/core": coreFs,
      "/work": workFs,
      "/mnt/tmp": tmpFs,
    },
    commands,
  });
  const bootMs = performance.now() - tBoot;

  const mooncSetup =
    mode === "wasm-bridge"
      ? `cat << 'EOF' > /root/.moon/bin/moonc
#!/bin/sh
id=$$
/run/kw/bin/moonc_bridge "$id" "$@" | tar -xf - -C /
[ -s "/tmp/mc_$id.out" ] && cat "/tmp/mc_$id.out"
[ -s "/tmp/mc_$id.err" ] && cat "/tmp/mc_$id.err" >&2
rc=$(cat "/tmp/mc_$id.rc" 2>/dev/null || echo 1)
rm -f "/tmp/mc_$id.out" "/tmp/mc_$id.err" "/tmp/mc_$id.rc"
exit "$rc"
EOF
chmod +x /root/.moon/bin/moonc`
      : `cp /mnt/moonbin/moonc /root/.moon/bin/moonc && chmod +x /root/.moon/bin/moonc`;

  await vm.exec("sh", [
    "-c",
    `
    mkdir -p /lib/aarch64-linux-gnu /root/.moon/bin
    for f in ld-linux-aarch64.so.1 libc.so.6 libm.so.6 libgcc_s.so.1 libdl.so.2 libpthread.so.0; do
      ln -sf /mnt/glibc/$f /lib/$f
      ln -sf /mnt/glibc/$f /lib/aarch64-linux-gnu/$f
    done
    cp /mnt/moonbin/moon /root/.moon/bin/moon
    chmod +x /root/.moon/bin/moon
    ${mooncSetup}
  `,
  ]);

  const env = {
    PATH: "/root/.moon/bin:/run/kw/bin:/usr/bin:/bin",
    MOON_HOME: "/root/.moon",
    MOONC_OVERRIDE: "/root/.moon/bin/moonc",
    MOONRUN_OVERRIDE: "/run/kw/bin/moonrun",
    TMPDIR: "/mnt/tmp",
  };

  return {
    vm,
    workFs,
    env,
    bootMs,
    resetMooncStats: () => {
      mooncTimeMs = 0;
      mooncCount = 0;
    },
    getMooncStats: () => ({ mooncTimeMs: Math.round(mooncTimeMs), mooncCount }),
  };
}

async function benchUnkernel(project, { mode, jit = true, coreFs, mooncModule, runs = RUNS }) {
  const ctx = await createUnkernelVm({ mode, jit, coreFs, mooncModule, project });
  const metrics = {
    buildWasmGc: [],
    warmBuildWasmGc: [],
    buildJs: [],
    testWasmGc: [],
    runWasmGc: [],
    checkWasmGc: [],
  };
  const mooncBreakdown = {};

  async function runCmd(key, cmd, clearBuild = true) {
    if (clearBuild) {
      await ctx.vm.exec("sh", ["-c", "rm -rf /work/_build"]);
    }
    ctx.resetMooncStats();
    const t = performance.now();
    const r = await ctx.vm.exec("sh", ["-c", `cd /work && ${cmd}`], { env: ctx.env });
    const dt = performance.now() - t;
    if (r.exitCode !== 0) {
      throw new Error(`${mode}/${project.id}/${key} failed (${r.exitCode}):\n${r.stdout}\n${r.stderr}`);
    }
    metrics[key].push(dt);
    mooncBreakdown[key] = ctx.getMooncStats();
    return { dt, stdout: r.stdout, stderr: r.stderr };
  }

  let sampleRunOutput = "";
  let sampleTestOutput = "";

  for (let i = 0; i < runs; i++) {
    await ctx.vm.exec("sh", ["-c", "rm -rf /work/_build"]);

    await runCmd("buildWasmGc", "moon build --target wasm-gc", false);
    await runCmd("warmBuildWasmGc", "moon build --target wasm-gc", false);
    const runRes = await runCmd("runWasmGc", "moon run cmd/main --target wasm-gc", false);
    if (i === 0) sampleRunOutput = runRes.stdout.trim();

    await runCmd("buildJs", "moon build --target js", true);
    const testRes = await runCmd("testWasmGc", "moon test --target wasm-gc", true);
    if (i === 0) sampleTestOutput = testRes.stdout.trim();

    await runCmd("checkWasmGc", "moon check --target wasm-gc", true);
  }

  const jitStats = ctx.vm.stats();
  await ctx.vm.stop();

  return {
    bootMs: Math.round(ctx.bootMs),
    timingsMs: Object.fromEntries(
      Object.entries(metrics).map(([k, v]) => [k, Math.round(median(v))])
    ),
    mooncBreakdown: mode === "wasm-bridge" ? mooncBreakdown : undefined,
    sampleRunOutput,
    sampleTestOutput,
    jitBlocksCompiled: jitStats?.jit?.compiled ?? null,
  };
}

async function main() {
  chmodSync(join(CACHE, "aarch64/bin/moon"), 0o755);
  chmodSync(join(CACHE, "aarch64/bin/moonc"), 0o755);

  console.log("Compiling moonc.wasm module once...");
  const tComp = performance.now();
  const mooncModule = await compileMooncModule(
    readFileSync(join(CACHE, "wasm/moonc.assets/code-df0a323afe8040a8b82b.wasm"))
  );
  const mooncWasmCompileMs = Math.round(performance.now() - tComp);
  console.log(`moonc.wasm compiled in ${mooncWasmCompileMs}ms`);

  console.log("Loading MoonBit core into MemoryFs...");
  const coreFs = new MemoryFs();
  loadDirToMemoryFs(coreFs, join(os.homedir(), ".moon/lib/core"), "", (rel) =>
    !rel.startsWith("/_build/native") &&
    !rel.startsWith("/_build/wasm/") &&
    rel !== "/_build/wasm" &&
    !rel.startsWith("/_build/js/debug") &&
    !rel.startsWith("/_build/wasm-gc/debug") &&
    !rel.startsWith("/.git")
  );

  const results = {
    meta: {
      date: new Date().toISOString(),
      hostPlatform: `${os.platform()}-${os.arch()}`,
      cpu: os.cpus()[0]?.model ?? "unknown",
      nodeVersion: process.version,
      unkernelVersion: JSON.parse(readFileSync(join(ROOT, "node_modules/unkernel/package.json"), "utf-8")).version,
      moonVersion: execFileSync("moon", ["--version"], { encoding: "utf-8" }).trim(),
      mooncVersion: execFileSync("moonc", ["-v"], { encoding: "utf-8" }).trim(),
      mooncWasmCompileMs,
      runsPerBenchmark: RUNS,
    },
    projects: {},
  };

  for (const project of [SMALL_PROJECT, MEDIUM_PROJECT]) {
    console.log(`\n==============================`);
    console.log(`Benchmarking project: ${project.name}`);
    console.log(`==============================`);

    console.log("1/4 host-native...");
    const hostNative = await benchHostNative(project);
    console.log("  host-native:", hostNative);

    console.log("2/4 unkernel + moonc.wasm (host bridge)...");
    const unkernelWasm = await benchUnkernel(project, {
      mode: "wasm-bridge",
      jit: true,
      coreFs,
      mooncModule,
      runs: RUNS,
    });
    console.log("  unkernel-wasm-bridge:", unkernelWasm.timingsMs, "moonc:", unkernelWasm.mooncBreakdown);

    console.log("3/4 unkernel + moonc native (aarch64, kwemu JIT)...");
    const unkernelNativeJit = await benchUnkernel(project, {
      mode: "native-aarch64",
      jit: true,
      coreFs,
      mooncModule,
      runs: RUNS,
    });
    console.log("  unkernel-native-jit:", unkernelNativeJit.timingsMs);

    console.log("4/4 unkernel + moonc native (aarch64, JIT off)...");
    const unkernelNativeNoJit = await benchUnkernel(project, {
      mode: "native-aarch64",
      jit: false,
      coreFs,
      mooncModule,
      runs: 1,
    });
    console.log("  unkernel-native-nojit:", unkernelNativeNoJit.timingsMs);

    results.projects[project.id] = {
      name: project.name,
      description: project.description,
      fileCount: Object.keys(project.files).length,
      loc: Object.values(project.files).reduce((s, c) => s + c.split("\n").length, 0),
      hostNative,
      unkernelWasm,
      unkernelNativeJit,
      unkernelNativeNoJit,
    };
  }

  mkdirSync(join(ROOT, "bench"), { recursive: true });
  writeFileSync(join(ROOT, "bench/results.json"), JSON.stringify(results, null, 2));
  console.log("\nSaved bench/results.json!");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
