/**
 * Lightweight JS/Wasm-GC implementation of `moonrun` for unkernel host commands.
 * Executes MoonBit wasm-gc executables and test drivers directly on the host V8/browser
 * WebAssembly engine — eliminating the need to ship a 38 MB aarch64 moonrun binary.
 */

const textEncoder = new TextEncoder();

function parseTestArgs(argStr) {
  // Format: "file1.mbt:0-2,4/file2.mbt:0-1" or "file1.mbt:0-2"
  const specs = [];
  for (const part of argStr.split("/")) {
    if (!part) continue;
    const colon = part.lastIndexOf(":");
    if (colon === -1) continue;
    const file = part.slice(0, colon);
    const ranges = part.slice(colon + 1);
    const indices = [];
    for (const r of ranges.split(",")) {
      if (!r) continue;
      if (r.includes("-")) {
        const [a, b] = r.split("-").map(Number);
        for (let i = a; i < b; i++) indices.push(i);
      } else {
        indices.push(Number(r));
      }
    }
    specs.push({ file, indices });
  }
  return specs;
}

export async function runMoonrunHost({ args, cwd, router }) {
  if (args.includes("--version") || args.includes("-V")) {
    return { exitCode: 0, stdout: "moonrun-host-bridge 0.1.0 (Host Wasm-GC)\n", stderr: "" };
  }

  let testArgValue = null;
  let wasmPath = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--test-args=")) {
      testArgValue = a.slice("--test-args=".length);
    } else if (a === "--test-args" && i + 1 < args.length) {
      testArgValue = args[++i];
    } else if (a.endsWith(".wasm") && !wasmPath) {
      wasmPath = a;
    }
  }

  if (!wasmPath) {
    return { exitCode: 1, stdout: "", stderr: `moonrun-host: no .wasm file in args: ${args.join(" ")}\n` };
  }

  const abs = wasmPath.startsWith("/") ? wasmPath : `${cwd === "/" ? "" : cwd}/${wasmPath}`;
  const target = router.resolve(abs);
  if (!target || !target.fs.exists(target.rel)) {
    return { exitCode: 1, stdout: "", stderr: `moonrun-host: file not found: ${abs}\n` };
  }

  const bytes = target.fs.readFile(target.rel);
  const mod = await WebAssembly.compile(bytes);

  const outLines = [];
  let lineBuf = [];
  const flushChar = (ch) => {
    if (ch === 10) {
      outLines.push(String.fromCharCode(...lineBuf));
      lineBuf = [];
    } else {
      lineBuf.push(ch);
    }
  };

  const tag = new WebAssembly.Tag({ parameters: [] });
  let currentFileName = "";
  let fileNameBytes = new Uint8Array(0);
  let fileNamePos = 0;

  const imports = {
    spectest: {
      print_char: flushChar,
    },
    exception: {
      tag,
      throw: () => {
        throw new WebAssembly.Exception(tag, []);
      },
    },
    __moonbit_fs_unstable: {
      begin_read_string: () => {
        fileNameBytes = textEncoder.encode(currentFileName);
        fileNamePos = 0;
        return fileNameBytes.length;
      },
      string_read_char: () => (fileNamePos < fileNameBytes.length ? fileNameBytes[fileNamePos++] : -1),
      finish_read_string: () => {},
    },
  };

  let exitCode = 0;
  let stderr = "";
  try {
    const instance = await WebAssembly.instantiate(mod, imports);
    if (typeof instance.exports._start === "function") {
      instance.exports._start();
    }
    if (testArgValue && typeof instance.exports.moonbit_test_driver_internal_execute === "function") {
      const specs = parseTestArgs(testArgValue);
      for (const spec of specs) {
        currentFileName = spec.file;
        for (const idx of spec.indices) {
          try {
            instance.exports.moonbit_test_driver_internal_execute(0, idx);
          } catch (e) {
            // Test driver catches MoonBit panics internally; unexpected JS/Wasm traps fail the test
            stderr += `Trap in ${spec.file}#${idx}: ${e?.message || e}\n`;
            exitCode = 1;
          }
        }
      }
      if (typeof instance.exports.moonbit_test_driver_finish === "function") {
        instance.exports.moonbit_test_driver_finish();
      }
    }
  } catch (e) {
    stderr += `moonrun-host error: ${e?.stack || e}\n`;
    exitCode = 1;
  }

  if (lineBuf.length) outLines.push(String.fromCharCode(...lineBuf));
  const stdout = outLines.length ? outLines.join("\n") + "\n" : "";
  return { exitCode, stdout, stderr };
}
