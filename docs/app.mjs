import { createKernel, MemoryFs, checkSupport } from "./vendor/unkernel/web.mjs";
import { compileMooncModule, runMooncWasm, MountRouter, buildTar } from "./src/moonc-wasm.mjs";
import { runMoonrunHost } from "./src/moonrun-host.mjs";
import { SMALL_PROJECT, MEDIUM_PROJECT } from "./src/projects.mjs";
import { gunzip, extractTarGzToMemoryFs } from "./src/tar.mjs";

const PROJECTS = {
  hello: SMALL_PROJECT,
  exprlang: MEDIUM_PROJECT,
};

// State
let currentProjectId = "hello";
let currentFiles = { ...PROJECTS[currentProjectId].files };
let activeFile = "cmd/main/main.mbt";
let currentBackend = "wasm"; // "wasm" | "native"
let benchProjectId = "exprlang";
let benchData = null;

let vm = null;
let workFs = null;
let coreFs = null;
let tmpFs = null;
let runtimeFs = null;
let router = null;
let mooncModule = null;
let nativeMooncLoaded = false;
let busy = false;
let lastRunMooncStats = { ms: 0, count: 0 };

// DOM refs
const elSupportPill = document.getElementById("support-pill");
const elBtnBoot = document.getElementById("btn-boot");
const elBtnH2H = document.getElementById("btn-h2h");
const elBtnClearTerm = document.getElementById("btn-clear-term");
const elStatusDot = document.getElementById("status-dot");
const elStatusText = document.getElementById("status-text");
const elStatusMetrics = document.getElementById("status-metrics");
const elFileTabs = document.getElementById("file-tabs");
const elCodeEditor = document.getElementById("code-editor");
const elTerminal = document.getElementById("terminal");
const elShellForm = document.getElementById("shell-form");
const elShellInput = document.getElementById("shell-input");
const elCmdButtons = document.querySelectorAll("#cmd-buttons [data-cmd]");
const elH2HBox = document.getElementById("h2h-box");
const elH2HMeta = document.getElementById("h2h-meta");
const elH2HContent = document.getElementById("h2h-content");

function setStatus(state, text, metrics = "") {
  elStatusDot.className = "status-dot" + (state ? ` ${state}` : "");
  elStatusText.textContent = text;
  if (metrics !== undefined) elStatusMetrics.textContent = metrics;
}

function appendTerm(text, cls = "") {
  const span = document.createElement("span");
  if (cls) span.className = cls;
  span.textContent = text;
  elTerminal.appendChild(span);
  elTerminal.scrollTop = elTerminal.scrollHeight;
}

function setControlsEnabled(enabled) {
  for (const btn of elCmdButtons) btn.disabled = !enabled;
  elBtnH2H.disabled = !enabled;
  elShellInput.disabled = !enabled;
}

// ---------- Editor & File Tabs ----------

function renderFileTabs() {
  elFileTabs.innerHTML = "";
  const names = Object.keys(currentFiles);
  if (!names.includes(activeFile)) activeFile = names[0];
  for (const name of names) {
    const btn = document.createElement("button");
    btn.className = "file-tab" + (name === activeFile ? " active" : "");
    btn.textContent = name;
    btn.addEventListener("click", () => {
      activeFile = name;
      renderFileTabs();
      elCodeEditor.value = currentFiles[activeFile] ?? "";
    });
    elFileTabs.appendChild(btn);
  }
  elCodeEditor.value = currentFiles[activeFile] ?? "";
}

let dirtyEditorFiles = new Set();

elCodeEditor.addEventListener("input", () => {
  currentFiles[activeFile] = elCodeEditor.value;
  dirtyEditorFiles.add(activeFile);
});

async function syncDirtyFilesToGuest() {
  if (!vm || dirtyEditorFiles.size === 0) return;
  const entries = [];
  for (const rel of dirtyEditorFiles) {
    entries.push({ path: `work/${rel}`, data: currentFiles[rel] ?? "" });
  }
  const tarBytes = buildTar(entries);
  await vm.exec("tar", ["-xf", "-", "-C", "/"], { input: tarBytes });
  dirtyEditorFiles.clear();
}

async function loadProjectIntoGuest(projectId) {
  currentProjectId = projectId;
  currentFiles = { ...PROJECTS[projectId].files };
  activeFile = currentFiles["cmd/main/main.mbt"] ? "cmd/main/main.mbt" : Object.keys(currentFiles)[0];
  dirtyEditorFiles.clear();
  renderFileTabs();

  if (!vm) return;
  const entries = Object.entries(currentFiles).map(([rel, data]) => ({
    path: `work/${rel}`,
    data,
  }));
  await vm.exec("sh", ["-c", "rm -rf /work/* /work/.[!.]*"]);
  await vm.exec("tar", ["-xf", "-", "-C", "/"], { input: buildTar(entries) });
  appendTerm(`\n# Switched workspace to ${PROJECTS[projectId].name}\n`, "dim-line");
}

// ---------- Fetch with progress ----------

async function fetchBytesWithProgress(url, label) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  const total = Number(res.headers.get("content-length") || 0);
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    const mb = (received / 1048576).toFixed(1);
    const pct = total ? ` (${Math.round((received / total) * 100)}%)` : "";
    setStatus("busy", `Downloading ${label}: ${mb} MB${pct}...`);
  }
  const out = new Uint8Array(received);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

// ---------- Boot & Backend Management ----------

function getEnvForBackend(backend) {
  return {
    PATH: "/root/.moon/bin:/run/kw/bin:/usr/bin:/bin",
    MOON_HOME: "/root/.moon",
    MOONC_OVERRIDE: backend === "wasm" ? "/root/.moon/bin/moonc-wasm" : "/root/.moon/bin/moonc-native",
    MOONRUN_OVERRIDE: "/run/kw/bin/moonrun",
    TMPDIR: "/mnt/tmp",
  };
}

async function ensureNativeMooncLoaded() {
  if (nativeMooncLoaded) return;
  const t0 = performance.now();
  const gz = await fetchBytesWithProgress("./assets/moonc-aarch64.gz", "native aarch64 moonc");
  setStatus("busy", "Decompressing native aarch64 moonc (26 MB ELF)...");
  const raw = await gunzip(gz);
  runtimeFs.writeFile("/bin/moonc-native", raw, { mode: 0o755 });
  await vm.exec("sh", ["-c", "cp /mnt/runtime/bin/moonc-native /root/.moon/bin/moonc-native && chmod +x /root/.moon/bin/moonc-native"]);
  nativeMooncLoaded = true;
  appendTerm(
    `# Loaded native aarch64 moonc ELF (${(raw.length / 1048576).toFixed(1)} MB) in ${Math.round(performance.now() - t0)} ms\n`,
    "meta-line"
  );
}

async function bootKernel() {
  if (vm || busy) return;
  busy = true;
  elBtnBoot.disabled = true;
  const tTotal = performance.now();

  try {
    const support = await checkSupport();
    if (!support.ok) {
      throw new Error(`Browser missing required WebAssembly features: ${(support.problems || []).join(", ")}`);
    }

    setStatus("busy", "Downloading moonc.wasm, runtime-base, and MoonBit core...");
    const [runtimeGz, coreGz, mooncWasmRes] = await Promise.all([
      fetchBytesWithProgress("./assets/runtime-base.tar.gz", "Rust moon + glibc"),
      fetchBytesWithProgress("./assets/core-bundle.tar.gz", "MoonBit core stdlib"),
      fetch("./assets/moonc.wasm"),
    ]);

    setStatus("busy", "Compiling moonc.wasm (Wasm-GC) & unpacking virtual filesystems...");
    const tComp = performance.now();
    mooncModule = await compileMooncModule(mooncWasmRes);
    const compileMs = Math.round(performance.now() - tComp);

    runtimeFs = new MemoryFs();
    coreFs = new MemoryFs();
    workFs = new MemoryFs();
    tmpFs = new MemoryFs();

    await extractTarGzToMemoryFs(runtimeGz, runtimeFs);
    await extractTarGzToMemoryFs(coreGz, coreFs);
    for (const [rel, content] of Object.entries(currentFiles)) {
      workFs.writeFile("/" + rel, content);
    }

    router = new MountRouter({
      "/work": workFs,
      "/root/.moon/lib/core": coreFs,
      "/mnt/tmp": tmpFs,
    });

    setStatus("busy", "Booting Linux 7.3.8 kernel (unkernel.wasm)...");
    const tBoot = performance.now();
    vm = await createKernel({
      mem: 512,
      jit: true,
      mounts: {
        "/mnt/runtime": runtimeFs,
        "/root/.moon/lib/core": coreFs,
        "/work": workFs,
        "/mnt/tmp": tmpFs,
      },
      commands: {
        moonc_bridge: async (ctx) => {
          const [id, ...realArgs] = ctx.args;
          const res = await runMooncWasm(mooncModule, {
            args: realArgs,
            cwd: ctx.cwd,
            env: ctx.env,
            router,
            captureWrites: true,
          });
          lastRunMooncStats.ms += res.durationMs;
          lastRunMooncStats.count += 1;

          const entries = [];
          for (const [absPath, data] of res.writtenFiles.entries()) {
            entries.push({ path: absPath.replace(/^\/+/, ""), data });
          }
          entries.push({ path: `tmp/mc_${id}.out`, data: res.stdout });
          entries.push({ path: `tmp/mc_${id}.err`, data: res.stderr });
          entries.push({ path: `tmp/mc_${id}.rc`, data: String(res.exitCode) });

          const w = ctx.stdout.getWriter();
          await w.write(buildTar(entries));
          w.releaseLock();
          return 0;
        },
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
      },
    });
    const bootMs = Math.round(performance.now() - tBoot);

    setStatus("busy", "Wiring minimal glibc + Rust moon inside Linux...");
    await vm.exec("sh", [
      "-c",
      `
      mkdir -p /lib/aarch64-linux-gnu /root/.moon/bin
      for f in ld-linux-aarch64.so.1 libc.so.6 libm.so.6 libgcc_s.so.1 libdl.so.2 libpthread.so.0; do
        ln -sf /mnt/runtime/glibc/$f /lib/$f
        ln -sf /mnt/runtime/glibc/$f /lib/aarch64-linux-gnu/$f
      done
      cp /mnt/runtime/bin/moon /root/.moon/bin/moon
      chmod +x /root/.moon/bin/moon
      cat << 'EOF' > /root/.moon/bin/moonc-wasm
#!/bin/sh
id=$$
/run/kw/bin/moonc_bridge "$id" "$@" | tar -xf - -C /
[ -s "/tmp/mc_$id.out" ] && cat "/tmp/mc_$id.out"
[ -s "/tmp/mc_$id.err" ] && cat "/tmp/mc_$id.err" >&2
rc=$(cat "/tmp/mc_$id.rc" 2>/dev/null || echo 1)
rm -f "/tmp/mc_$id.out" "/tmp/mc_$id.err" "/tmp/mc_$id.rc"
exit "$rc"
EOF
      chmod +x /root/.moon/bin/moonc-wasm
      ln -sf /root/.moon/bin/moonc-wasm /root/.moon/bin/moonc
      `,
    ]);

    const totalMs = Math.round(performance.now() - tTotal);
    setStatus(
      "ready",
      `Ready — Linux 7.3.8 + Rust moon booted in ${bootMs} ms`,
      `moonc.wasm compile: ${compileMs} ms · setup total: ${(totalMs / 1000).toFixed(1)} s`
    );
    elBtnBoot.textContent = "Kernel Running ✓";
    setControlsEnabled(true);

    appendTerm(`# Linux kernel booted in ${bootMs} ms (moonc.wasm compiled in ${compileMs} ms)\n`, "meta-line");
    await runGuestCommand("moon version --all", { backend: currentBackend });
  } catch (err) {
    setStatus("err", `Boot failed: ${err?.message || err}`);
    appendTerm(`ERROR: ${err?.stack || err}\n`, "err-line");
    elBtnBoot.disabled = false;
  } finally {
    busy = false;
  }
}

async function runGuestCommand(cmd, { backend = currentBackend, clearBuild = false, quiet = false } = {}) {
  if (!vm) return null;
  if (backend === "native" && !nativeMooncLoaded) {
    await ensureNativeMooncLoaded();
  }
  await syncDirtyFilesToGuest();
  if (clearBuild) {
    await vm.exec("sh", ["-c", "rm -rf /work/_build"]);
  }

  lastRunMooncStats = { ms: 0, count: 0 };
  const label = backend === "wasm" ? "moonc.wasm" : "moonc-native";
  if (!quiet) {
    appendTerm(`\n$ [${label}] ${cmd}\n`, "cmd-line");
  }
  setStatus("busy", `Running (${label}): ${cmd}...`);

  const t0 = performance.now();
  const r = await vm.exec("sh", ["-c", `cd /work && ${cmd}`], { env: getEnvForBackend(backend) });
  const wallMs = Math.round(performance.now() - t0);

  if (!quiet) {
    if (r.stdout) appendTerm(r.stdout);
    if (r.stderr) appendTerm(r.stderr, r.exitCode === 0 ? "dim-line" : "err-line");
    const detail =
      backend === "wasm" && lastRunMooncStats.count > 0
        ? ` (${lastRunMooncStats.count} moonc.wasm calls = ${Math.round(lastRunMooncStats.ms)} ms, Rust moon = ${Math.max(0, wallMs - Math.round(lastRunMooncStats.ms))} ms)`
        : "";
    appendTerm(`→ exit ${r.exitCode} in ${wallMs} ms${detail}\n`, r.exitCode === 0 ? "meta-line" : "err-line");
  }

  setStatus("ready", `Ready (${label})`, `Last command: ${wallMs} ms (exit ${r.exitCode})`);
  return {
    wallMs,
    exitCode: r.exitCode,
    mooncMs: Math.round(lastRunMooncStats.ms),
    mooncCount: lastRunMooncStats.count,
    stdout: r.stdout,
    stderr: r.stderr,
  };
}

async function runHeadToHeadInBrowser() {
  if (!vm || busy) return;
  busy = true;
  setControlsEnabled(false);
  elH2HBox.classList.remove("hidden");
  elH2HContent.innerHTML = `<div style="color:var(--text-dim);font-family:var(--mono);font-size:0.82rem">Running live comparison on <strong>${PROJECTS[currentProjectId].name}</strong> in your browser...</div>`;
  elH2HMeta.textContent = "Running...";

  try {
    await ensureNativeMooncLoaded();
    const tasks = [
      { key: "buildWasmGc", label: "moon build --target wasm-gc (cold)", cmd: "moon build --target wasm-gc", clear: true },
      { key: "runWasmGc", label: "moon run cmd/main --target wasm-gc", cmd: "moon run cmd/main --target wasm-gc", clear: false },
      { key: "testWasmGc", label: "moon test --target wasm-gc (cold)", cmd: "moon test --target wasm-gc", clear: true },
    ];

    const rows = [];
    for (const task of tasks) {
      const w = await runGuestCommand(task.cmd, { backend: "wasm", clearBuild: task.clear });
      const n = await runGuestCommand(task.cmd, { backend: "native", clearBuild: task.clear });
      rows.push({ ...task, wasm: w, native: n });
    }

    elH2HMeta.textContent = `${PROJECTS[currentProjectId].name} · Measured live in this tab`;
    elH2HContent.innerHTML = `
      <table>
        <thead>
          <tr>
            <th>Command</th>
            <th class="num">moonc.wasm (Host Bridge)</th>
            <th class="num">moonc Native (aarch64 JIT)</th>
            <th class="num">Speedup</th>
          </tr>
        </thead>
        <tbody>
          ${rows
            .map((r) => {
              const ratio = (r.native.wallMs / Math.max(1, r.wasm.wallMs)).toFixed(2);
              const detail =
                r.wasm.mooncCount > 0
                  ? ` <span style="color:var(--text-muted)">(${r.wasm.mooncCount} calls: ${r.wasm.mooncMs}ms)</span>`
                  : "";
              return `
                <tr>
                  <td><code>${r.label}</code></td>
                  <td class="num" style="color:var(--cyan)">${r.wasm.wallMs} ms${detail}</td>
                  <td class="num" style="color:var(--amber)">${r.native.wallMs} ms</td>
                  <td class="num" style="color:var(--green)">${ratio}×</td>
                </tr>
              `;
            })
            .join("")}
        </tbody>
      </table>
    `;
  } catch (err) {
    elH2HContent.innerHTML = `<div style="color:var(--red)">Benchmark failed: ${err?.message || err}</div>`;
  } finally {
    busy = false;
    setControlsEnabled(true);
  }
}

// ---------- Recorded Benchmark Rendering ----------

function renderBenchmarks() {
  if (!benchData) return;
  const proj = benchData.projects[benchProjectId];
  if (!proj) return;

  const commands = [
    { key: "buildWasmGc", label: "moon build --target wasm-gc (cold)" },
    { key: "warmBuildWasmGc", label: "moon build --target wasm-gc (warm / 0 tasks)" },
    { key: "buildJs", label: "moon build --target js (cold)" },
    { key: "checkWasmGc", label: "moon check --target wasm-gc (cold)" },
    { key: "runWasmGc", label: "moon run cmd/main --target wasm-gc (warm)" },
    { key: "testWasmGc", label: "moon test --target wasm-gc (cold)" },
  ];

  const chartsEl = document.getElementById("bench-charts");
  chartsEl.innerHTML = "";

  for (const c of commands) {
    const vHost = proj.hostNative[c.key];
    const vWasm = proj.unkernelWasm.timingsMs[c.key];
    const vJit = proj.unkernelNativeJit.timingsMs[c.key];
    const vNoJit = proj.unkernelNativeNoJit.timingsMs[c.key];
    const maxVal = Math.max(vHost, vWasm, vJit, vNoJit, 1);

    const mc = proj.unkernelWasm.mooncBreakdown?.[c.key];
    const badge =
      mc && mc.mooncCount > 0
        ? `<span style="color:var(--text-dim);font-size:0.78rem">${mc.mooncCount} moonc calls · moonc.wasm = ${mc.mooncTimeMs} ms</span>`
        : `<span style="color:var(--text-muted);font-size:0.78rem">0 moonc calls (pure Rust moon)</span>`;

    const group = document.createElement("div");
    group.className = "chart-group";
    group.innerHTML = `
      <div class="chart-group-title">
        <span><code>${c.label}</code></span>
        ${badge}
      </div>
      ${[
        { name: "Host Native (macOS arm64)", val: vHost, cls: "bar-host" },
        { name: "Unkernel + moonc.wasm (Host Bridge)", val: vWasm, cls: "bar-wasm" },
        { name: "Unkernel + moonc Native (aarch64 JIT)", val: vJit, cls: "bar-jit" },
        { name: "Unkernel + moonc Native (JIT off)", val: vNoJit, cls: "bar-nojit" },
      ]
        .map(
          (row) => `
          <div class="chart-row">
            <div class="chart-label">${row.name}</div>
            <div class="bar-track">
              <div class="bar-fill ${row.cls}" style="width: ${Math.max(1.2, (row.val / maxVal) * 100).toFixed(1)}%"></div>
            </div>
            <div class="chart-val">${row.val.toLocaleString()} ms</div>
          </div>
        `
        )
        .join("")}
    `;
    chartsEl.appendChild(group);
  }

  const tableWrap = document.getElementById("bench-table-wrap");
  tableWrap.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Command</th>
          <th class="num">Host Native</th>
          <th class="num">Unkernel + Wasm</th>
          <th class="num">Unkernel + Native JIT</th>
          <th class="num">Unkernel + No-JIT</th>
          <th class="num">Wasm vs Native JIT</th>
        </tr>
      </thead>
      <tbody>
        ${commands
          .map((c) => {
            const vHost = proj.hostNative[c.key];
            const vWasm = proj.unkernelWasm.timingsMs[c.key];
            const vJit = proj.unkernelNativeJit.timingsMs[c.key];
            const vNoJit = proj.unkernelNativeNoJit.timingsMs[c.key];
            const speedup = (vJit / Math.max(1, vWasm)).toFixed(2);
            return `
              <tr>
                <td><code>${c.label}</code></td>
                <td class="num">${vHost.toLocaleString()} ms</td>
                <td class="num" style="color:var(--cyan)">${vWasm.toLocaleString()} ms</td>
                <td class="num" style="color:var(--amber)">${vJit.toLocaleString()} ms</td>
                <td class="num" style="color:var(--text-dim)">${vNoJit.toLocaleString()} ms</td>
                <td class="num" style="color:var(--green)">${speedup}×</td>
              </tr>
            `;
          })
          .join("")}
      </tbody>
    </table>
  `;
}

async function initBenchmarks() {
  try {
    const res = await fetch("./data/bench-results.json");
    benchData = await res.json();
    const m = benchData.meta;
    const moonFirstLine = String(m.moonVersion || "").split("\n")[0].replace(/\s+~\/.*$/, "");
    document.getElementById("bench-env-desc").innerHTML =
      `Measured on <strong>${m.cpu}</strong> (${m.hostPlatform}, Node ${m.nodeVersion}) · ` +
      `<code>unkernel ${m.unkernelVersion}</code> · <code>${moonFirstLine}</code> · ` +
      `<code>moonc ${m.mooncVersion}</code> (median of ${m.runsPerBenchmark} runs).`;

    const expr = benchData.projects.exprlang;
    document.getElementById("kpi-boot").textContent = `${expr.unkernelWasm.bootMs} ms`;
    document.getElementById("kpi-wasm-build").textContent = `${expr.unkernelWasm.timingsMs.buildWasmGc} ms`;
    document.getElementById("kpi-native-build").textContent = `${expr.unkernelNativeJit.timingsMs.buildWasmGc.toLocaleString()} ms`;
    const testRatio = (expr.unkernelNativeJit.timingsMs.testWasmGc / expr.unkernelWasm.timingsMs.testWasmGc).toFixed(2);
    document.getElementById("kpi-test-speedup").textContent = `${testRatio}× faster`;

    renderBenchmarks();
  } catch (err) {
    document.getElementById("bench-env-desc").textContent = `Could not load bench-results.json: ${err}`;
  }
}

// ---------- Wire Events ----------

elBtnBoot.addEventListener("click", bootKernel);
elBtnH2H.addEventListener("click", runHeadToHeadInBrowser);
elBtnClearTerm.addEventListener("click", () => {
  elTerminal.innerHTML = "";
});

for (const btn of elCmdButtons) {
  btn.addEventListener("click", async () => {
    if (busy || !vm) return;
    busy = true;
    setControlsEnabled(false);
    try {
      await runGuestCommand(btn.dataset.cmd);
    } finally {
      busy = false;
      setControlsEnabled(true);
    }
  });
}

elShellForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const cmd = elShellInput.value.trim();
  if (!cmd || busy || !vm) return;
  elShellInput.value = "";
  busy = true;
  setControlsEnabled(false);
  try {
    await runGuestCommand(cmd);
  } finally {
    busy = false;
    setControlsEnabled(true);
    elShellInput.focus();
  }
});

document.getElementById("project-switch").addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-project]");
  if (!btn || busy) return;
  for (const b of e.currentTarget.querySelectorAll("button")) b.classList.remove("active");
  btn.classList.add("active");
  busy = true;
  setControlsEnabled(false);
  try {
    await loadProjectIntoGuest(btn.dataset.project);
  } finally {
    busy = false;
    if (vm) setControlsEnabled(true);
  }
});

document.getElementById("backend-switch").addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-backend]");
  if (!btn || busy) return;
  for (const b of e.currentTarget.querySelectorAll("button")) b.classList.remove("active");
  btn.classList.add("active");
  currentBackend = btn.dataset.backend;
  if (vm && currentBackend === "native" && !nativeMooncLoaded) {
    busy = true;
    setControlsEnabled(false);
    try {
      await ensureNativeMooncLoaded();
      setStatus("ready", "Ready (moonc-native aarch64)");
    } catch (err) {
      setStatus("err", `Failed to load native moonc: ${err?.message || err}`);
    } finally {
      busy = false;
      setControlsEnabled(true);
    }
  } else if (vm) {
    setStatus("ready", `Ready (${currentBackend === "wasm" ? "moonc.wasm" : "moonc-native aarch64"})`);
  }
});

document.getElementById("bench-project-switch").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-bench-proj]");
  if (!btn) return;
  for (const b of e.currentTarget.querySelectorAll("button")) b.classList.remove("active");
  btn.classList.add("active");
  benchProjectId = btn.dataset.benchProj;
  renderBenchmarks();
});

// ---------- Init ----------

renderFileTabs();
initBenchmarks();

checkSupport().then((support) => {
  if (support.ok) {
    elSupportPill.textContent = "Browser JSPI + Wasm OK";
    elSupportPill.classList.add("ok");
    if (new URLSearchParams(location.search).get("autoboot") === "1") {
      bootKernel();
    }
  } else {
    const why = (support.problems || []).join(", ") || "JSPI unavailable";
    elSupportPill.textContent = `Missing: ${why}`;
    elSupportPill.classList.add("warn");
    setStatus("err", `Your browser lacks WebAssembly JSPI (${why}). Use Chrome 137+, Firefox 153+, or Safari 27+.`);
    elBtnBoot.disabled = true;
  }
});
