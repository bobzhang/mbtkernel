/**
 * Reusable wasm_of_ocaml runner for moonc.wasm (compiled with wasm-gc + JSPI).
 * Works identically in Node.js and browsers using a VirtualFs (backed by unkernel MemoryFs).
 */

const textDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
const textEncoder = new TextEncoder();

const MATH_IMPORTS = {
  cos: Math.cos,
  sin: Math.sin,
  tan: Math.tan,
  acos: Math.acos,
  asin: Math.asin,
  atan: Math.atan,
  cosh: Math.cosh,
  sinh: Math.sinh,
  tanh: Math.tanh,
  acosh: Math.acosh,
  asinh: Math.asinh,
  atanh: Math.atanh,
  cbrt: Math.cbrt,
  exp: Math.exp,
  expm1: Math.expm1,
  log: Math.log,
  log1p: Math.log1p,
  log2: Math.log2,
  log10: Math.log10,
  atan2: Math.atan2,
  hypot: Math.hypot,
  pow: Math.pow,
  fmod: (a, b) => a % b,
};

const TYPED_ARRAYS = [
  Float32Array,
  Float64Array,
  Int8Array,
  Uint8Array,
  Int16Array,
  Uint16Array,
  Int32Array,
  Int32Array,
  Int32Array,
  Int32Array,
  Float32Array,
  Float64Array,
  Uint8Array,
  Uint16Array,
  Uint8ClampedArray,
];

function hashMix(h, d) {
  d = Math.imul(d, 0xcc9e2d51 | 0);
  d = (d << 15) | (d >>> 17);
  d = Math.imul(d, 0x1b873593);
  h ^= d;
  h = (h << 13) | (h >>> 19);
  return ((h + (h << 2)) | 0) + (0xe6546b64 | 0) | 0;
}

function hashString(h, s) {
  for (let i = 0; i < s.length; i++) h = hashMix(h, s.charCodeAt(i));
  return h ^ s.length;
}

const STRING_BUILTINS_FALLBACK = {
  test: (a) => +(typeof a === "string"),
  compare: (a, b) => (a < b ? -1 : +(a > b)),
  hash: hashString,
  decodeStringFromUTF8Array: () => "",
  encodeStringToUTF8Array: () => 0,
  fromCharCodeArray: () => "",
};

const COMPILE_OPTIONS = {
  builtins: ["js-string", "text-decoder", "text-encoder"],
};

class MooncExit {
  constructor(code) {
    this.code = code;
  }
}

function posixError(code, errno, syscall, path) {
  const err = new Error(`${code}: ${syscall} '${path}'`);
  err.code = code;
  err.errno = errno;
  err.syscall = syscall;
  err.path = path;
  return err;
}

function normalizePath(p, cwd) {
  const combined = p.startsWith("/") ? p : `${cwd === "/" ? "" : cwd}/${p}`;
  const parts = combined.split("/");
  const stack = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") stack.pop();
    else stack.push(part);
  }
  return "/" + stack.join("/");
}

/**
 * Multi-mount adapter over unkernel MemoryFs instances.
 * mounts: Array of { prefix: "/work", fs: MemoryFs } sorted longest-prefix first.
 */
export class MountRouter {
  constructor(mountMap) {
    this.mounts = Object.entries(mountMap)
      .map(([prefix, fs]) => ({
        prefix: prefix.endsWith("/") && prefix.length > 1 ? prefix.slice(0, -1) : prefix,
        fs,
      }))
      .sort((a, b) => b.prefix.length - a.prefix.length);
  }

  resolve(absPath) {
    for (const m of this.mounts) {
      if (absPath === m.prefix) {
        return { fs: m.fs, rel: "/" };
      }
      if (absPath.startsWith(m.prefix + "/")) {
        return { fs: m.fs, rel: absPath.slice(m.prefix.length) };
      }
    }
    return null;
  }

  // Resolve symlinks within mounts (basic single-level or chained resolution)
  resolveFollowingLinks(absPath, followLast = true, depth = 0) {
    if (depth > 16) throw posixError("ELOOP", -40, "stat", absPath);
    const m = this.resolve(absPath);
    if (!m) return null;
    if (followLast) {
      try {
        const attr = m.fs.stat(m.rel);
        if (attr && attr.type === "symlink") {
          const target = m.fs.readlink(m.rel);
          const dir = absPath.slice(0, absPath.lastIndexOf("/")) || "/";
          return this.resolveFollowingLinks(normalizePath(target, dir), true, depth + 1);
        }
      } catch {
        // fall through
      }
    }
    return m;
  }
}

/**
 * Compile moonc.wasm once and reuse across invocations.
 */
export async function compileMooncModule(source) {
  if (source instanceof WebAssembly.Module) return source;
  if (source instanceof Response) {
    if (typeof WebAssembly.compileStreaming === "function") {
      return WebAssembly.compileStreaming(source, COMPILE_OPTIONS);
    }
    return WebAssembly.compile(await source.arrayBuffer(), COMPILE_OPTIONS);
  }
  return WebAssembly.compile(source, COMPILE_OPTIONS);
}

/**
 * Build an uncompressed POSIX ustar tar archive from [{ path, data, mode? }].
 * Paths should be relative (no leading '/'). Supports paths up to 255 chars via ustar prefix.
 */
export function buildTar(entries) {
  const blocks = [];
  for (const entry of entries) {
    const cleanPath = entry.path.replace(/^\/+/, "");
    const data = typeof entry.data === "string" ? textEncoder.encode(entry.data) : entry.data;
    const mode = entry.mode ?? 0o644;

    let name = cleanPath;
    let prefix = "";
    if (name.length > 100) {
      const splitIdx = name.lastIndexOf("/", 154);
      if (splitIdx > 0 && name.length - splitIdx - 1 <= 100) {
        prefix = name.slice(0, splitIdx);
        name = name.slice(splitIdx + 1);
      }
    }

    const header = new Uint8Array(512);
    const writeStr = (off, str, max) => {
      const bytes = textEncoder.encode(str);
      header.set(bytes.subarray(0, max), off);
    };
    const writeOctal = (off, val, width) => {
      const s = val.toString(8).padStart(width - 1, "0") + "\0";
      writeStr(off, s, width);
    };

    writeStr(0, name, 100);
    writeOctal(100, mode, 8);
    writeOctal(108, 0, 8);
    writeOctal(116, 0, 8);
    writeOctal(124, data.length, 12);
    writeOctal(136, Math.floor(Date.now() / 1000), 12);
    // Checksum placeholder (8 spaces)
    header.fill(0x20, 148, 156);
    header[156] = 0x30; // '0' regular file
    writeStr(257, "ustar\0", 6);
    writeStr(263, "00", 2);
    if (prefix) writeStr(345, prefix, 155);

    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    const chk = sum.toString(8).padStart(6, "0") + "\0 ";
    writeStr(148, chk, 8);

    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) blocks.push(new Uint8Array(pad));
    }
  }
  // Two 512-byte zero blocks mark EOF
  blocks.push(new Uint8Array(1024));
  const total = blocks.reduce((s, b) => s + b.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const b of blocks) {
    out.set(b, off);
    off += b.length;
  }
  return out;
}

/**
 * Run moonc.wasm once against a MountRouter.
 * If captureWrites is true, file writes are buffered in memory (returned in writtenFiles)
 * instead of mutating the host MemoryFs directly — allowing the guest VFS to write them
 * coherently without Linux 9p dcache/metatimeout staleness.
 * Returns { exitCode, stdout, stderr, durationMs, writtenFiles }.
 */
export async function runMooncWasm(
  module,
  { args = [], cwd = "/work", env = {}, router, captureWrites = false, onStdout, onStderr }
) {
  const tStart = performance.now();
  let curCwd = cwd;
  const stdoutChunks = [];
  const stderrChunks = [];
  const overlayWrites = new Map(); // absPath -> Uint8Array (when captureWrites=true)
  const overlayDeleted = new Set();

  const channels = {
    map: new WeakMap(),
    set: new Set(),
    finalization: new FinalizationRegistry((ref) => channels.set.delete(ref)),
  };

  function registerChannel(a) {
    const ref = new WeakRef(a);
    channels.map.set(a, ref);
    channels.set.add(ref);
    channels.finalization.register(a, ref, a);
  }
  function unregisterChannel(a) {
    const ref = channels.map.get(a);
    if (ref) {
      channels.map.delete(a);
      channels.set.delete(ref);
      channels.finalization.unregister(a);
    }
  }
  function channelList() {
    return [...channels.set].map((r) => r.deref()).filter(Boolean);
  }

  // Virtual file descriptor table (0=stdin, 1=stdout, 2=stderr)
  let nextFd = 3;
  const fds = new Map();

  function getAttrOrThrow(absPath, followLinks, syscall) {
    if (captureWrites) {
      if (overlayDeleted.has(absPath)) throw posixError("ENOENT", -2, syscall, absPath);
      const ov = overlayWrites.get(absPath);
      if (ov) {
        const now = Date.now();
        return {
          type: "file",
          mode: 0o644,
          size: ov.length,
          ino: 99999,
          nlink: 1,
          uid: 0,
          gid: 0,
          atimeMs: now,
          mtimeMs: now,
          ctimeMs: now,
        };
      }
    }
    const target = router.resolveFollowingLinks(absPath, followLinks);
    if (!target) {
      // Virtual parent dirs of mount points exist as directories
      if (absPath === "/" || router.mounts.some((m) => m.prefix.startsWith(absPath + "/"))) {
        return {
          type: "dir",
          mode: 0o755,
          size: 0,
          ino: 1,
          nlink: 2,
          uid: 0,
          gid: 0,
          atimeMs: Date.now(),
          mtimeMs: Date.now(),
          ctimeMs: Date.now(),
        };
      }
      throw posixError("ENOENT", -2, syscall, absPath);
    }
    const attr = target.fs.stat(target.rel);
    if (!attr) throw posixError("ENOENT", -2, syscall, absPath);
    return attr;
  }

  function convertStat(attr, large) {
    let kind = 0;
    if (attr.type === "file") kind = 0;
    else if (attr.type === "dir") kind = 1;
    else if (attr.type === "symlink") kind = 4;
    const now = Date.now() / 1000;
    const atime = (attr.atimeMs ?? attr.atime ?? now * 1000) / 1000;
    const mtime = (attr.mtimeMs ?? attr.mtime ?? now * 1000) / 1000;
    const ctime = (attr.ctimeMs ?? attr.ctime ?? now * 1000) / 1000;
    return caml_alloc_stat(
      large,
      0,
      (attr.ino ?? 1) | 0,
      kind,
      attr.mode ?? (kind === 1 ? 0o755 : 0o644),
      attr.nlink ?? 1,
      attr.uid ?? 0,
      attr.gid ?? 0,
      0,
      BigInt(attr.size ?? 0),
      atime,
      mtime,
      ctime
    );
  }

  // Bit indices in moonc.js:
  // 0: O_RDONLY, 1: O_WRONLY, 2: O_RDWR, 3: O_APPEND, 4: O_CREAT, 5: O_TRUNC, 6: O_EXCL
  const BIT_WRONLY = 1 << 1;
  const BIT_RDWR = 1 << 2;
  const BIT_APPEND = 1 << 3;
  const BIT_CREAT = 1 << 4;
  const BIT_TRUNC = 1 << 5;
  const BIT_EXCL = 1 << 6;

  function vfsOpen(path, flags, mode) {
    const abs = normalizePath(path, curCwd);
    const target = router.resolveFollowingLinks(abs, true);
    if (!target && !captureWrites) throw posixError("ENOENT", -2, "open", abs);

    const hasOverlay = captureWrites && overlayWrites.has(abs);
    const isDeleted = captureWrites && overlayDeleted.has(abs);
    const exists = hasOverlay || (!isDeleted && target && target.fs.exists(target.rel));
    const isCreate = (flags & BIT_CREAT) !== 0;
    const isExcl = (flags & BIT_EXCL) !== 0;
    const isTrunc = (flags & BIT_TRUNC) !== 0;
    const isAppend = (flags & BIT_APPEND) !== 0;
    const isWrite = (flags & (BIT_WRONLY | BIT_RDWR)) !== 0;

    if (exists && isCreate && isExcl) {
      throw posixError("EEXIST", -17, "open", abs);
    }
    if (!exists && !isCreate) {
      throw posixError("ENOENT", -2, "open", abs);
    }

    let data;
    if (!exists || isTrunc) {
      data = new Uint8Array(0);
      if (isCreate || isTrunc) {
        if (captureWrites) {
          overlayDeleted.delete(abs);
          overlayWrites.set(abs, data);
        } else {
          target.fs.writeFile(target.rel, data, { mode: mode || 0o644 });
        }
      }
    } else if (hasOverlay) {
      data = new Uint8Array(overlayWrites.get(abs));
    } else {
      const attr = target.fs.stat(target.rel);
      if (attr && attr.type === "dir") {
        throw posixError("EISDIR", -21, "open", abs);
      }
      data = target.fs.readFile(target.rel);
    }

    const fd = nextFd++;
    fds.set(fd, {
      abs,
      target,
      data,
      pos: isAppend ? data.length : 0,
      append: isAppend,
      writable: isWrite || isCreate || isTrunc,
      dirty: isCreate || isTrunc,
      mode: mode || 0o644,
    });
    return fd;
  }

  function flushFd(entry) {
    if (entry.dirty) {
      if (captureWrites) {
        overlayDeleted.delete(entry.abs);
        overlayWrites.set(entry.abs, entry.data);
      } else {
        entry.target.fs.writeFile(entry.target.rel, entry.data, { mode: entry.mode });
      }
      entry.dirty = false;
    }
  }

  function vfsClose(fd) {
    const entry = fds.get(fd);
    if (!entry) return;
    flushFd(entry);
    fds.delete(fd);
  }

  function vfsWrite(fd, buf, offset, len, pos) {
    let bytes;
    if (typeof buf === "string") {
      bytes = textEncoder.encode(buf);
    } else {
      bytes = buf.subarray(offset, offset + len);
    }
    if (fd === 1) {
      const copy = new Uint8Array(bytes);
      stdoutChunks.push(copy);
      if (onStdout) onStdout(copy);
      return copy.length;
    }
    if (fd === 2) {
      const copy = new Uint8Array(bytes);
      stderrChunks.push(copy);
      if (onStderr) onStderr(copy);
      return copy.length;
    }
    const entry = fds.get(fd);
    if (!entry) throw posixError("EBADF", -9, "write", String(fd));

    const writePos = entry.append
      ? entry.data.length
      : pos === null || pos === undefined
        ? entry.pos
        : Number(pos);
    const endPos = writePos + bytes.length;
    if (endPos > entry.data.length) {
      const next = new Uint8Array(endPos);
      next.set(entry.data, 0);
      entry.data = next;
    }
    entry.data.set(bytes, writePos);
    if (pos === null || pos === undefined) {
      entry.pos = endPos;
    }
    entry.dirty = true;
    return bytes.length;
  }

  function vfsRead(fd, buf, offset, len, pos) {
    if (fd === 0) return 0; // EOF on stdin
    const entry = fds.get(fd);
    if (!entry) throw posixError("EBADF", -9, "read", String(fd));

    const readPos = pos === null || pos === undefined ? entry.pos : Number(pos);
    const avail = Math.max(0, entry.data.length - readPos);
    const n = Math.min(len, avail);
    if (n > 0) {
      buf.set(entry.data.subarray(readPos, readPos + n), offset);
      if (pos === null || pos === undefined) {
        entry.pos = readPos + n;
      }
    }
    return n;
  }

  function vfsFileSize(fd) {
    const entry = fds.get(fd);
    if (!entry) return 0n;
    return BigInt(entry.data.length);
  }

  let caml_callback,
    caml_alloc_tm,
    caml_alloc_stat,
    caml_start_fiber,
    caml_handle_uncaught_exception,
    caml_buffer,
    caml_extract_string,
    string_get,
    string_set,
    startFiberPromising,
    camlBufView,
    camlBufArr;

  const suspendFiber = WebAssembly?.Suspending
    ? new WebAssembly.Suspending((c, b) => new Promise((a) => c(a, b)))
    : (c, b) => new Promise((a) => c(a, b));

  const bindings = {
    jstag: WebAssembly.JSTag || new WebAssembly.Tag({ parameters: ["externref"], results: [] }),
    identity: (a) => a,
    from_bool: (a) => !!a,
    get: (a, b) => a[b],
    set: (a, b, c) => (a[b] = c),
    delete: (a, b) => delete a[b],
    instanceof: (a, b) => a instanceof b,
    typeof: (a) => typeof a,
    equals: (a, b) => a == b,
    strict_equals: (a, b) => a === b,
    fun_call: (a, b, c) => a.apply(b, c),
    meth_call: (a, b, c) => a[b].apply(a, c),
    new_array: (a) => new Array(a),
    new_obj: () => ({}),
    new: (a, b) => new a(...b),
    global_this: globalThis,
    iter_props: (a, b) => {
      for (const c in a) if (Object.hasOwn(a, c)) b(c);
    },
    array_length: (a) => a.length,
    array_get: (a, b) => a[b],
    array_set: (a, b, c) => (a[b] = c),
    read_string: (a) => textDecoder.decode(new Uint8Array(camlBufView, 0, a)),
    read_string_stream: (a, b) => textDecoder.decode(new Uint8Array(camlBufView, 0, a), { stream: b }),
    append_string: (a, b) => a + b,
    write_string: (a) => {
      let c = 0;
      let rem = a.length;
      for (;;) {
        const { read, written } = textEncoder.encodeInto(a.slice(c), camlBufArr);
        rem -= read;
        if (!rem) return written;
        caml_extract_string(written);
        c += read;
      }
    },
    ta_create: (a, b) => new TYPED_ARRAYS[a](b),
    ta_normalize: (a) => (a instanceof Uint32Array ? new Int32Array(a.buffer, a.byteOffset, a.length) : a),
    ta_kind: (b) => TYPED_ARRAYS.findIndex((a) => b instanceof a),
    ta_length: (a) => a.length,
    ta_get_f64: (a, b) => a[b],
    ta_get_f32: (a, b) => a[b],
    ta_get_i32: (a, b) => a[b],
    ta_get_i16: (a, b) => a[b],
    ta_get_ui16: (a, b) => a[b],
    ta_get_i8: (a, b) => a[b],
    ta_get_ui8: (a, b) => a[b],
    ta_get16_ui8: (a, b) => a[b] | (a[b + 1] << 8),
    ta_get32_ui8: (a, b) => a[b] | (a[b + 1] << 8) | (a[b + 2] << 16) | (a[b + 3] << 24),
    ta_set_f64: (a, b, c) => (a[b] = c),
    ta_set_f32: (a, b, c) => (a[b] = c),
    ta_set_i32: (a, b, c) => (a[b] = c),
    ta_set_i16: (a, b, c) => (a[b] = c),
    ta_set_ui16: (a, b, c) => (a[b] = c),
    ta_set_i8: (a, b, c) => (a[b] = c),
    ta_set_ui8: (a, b, c) => (a[b] = c),
    ta_set16_ui8: (a, b, c) => {
      a[b] = c;
      a[b + 1] = c >> 8;
    },
    ta_set32_ui8: (a, b, c) => {
      a[b] = c;
      a[b + 1] = c >> 8;
      a[b + 2] = c >> 16;
      a[b + 3] = c >> 24;
    },
    ta_fill: (a, b) => a.fill(b),
    ta_blit: (a, b) => b.set(a),
    ta_subarray: (a, b, c) => a.subarray(b, c),
    ta_set: (a, b, c) => a.set(b, c),
    ta_new: (a) => new Uint8Array(a),
    ta_copy: (a, b, c, d) => a.copyWithin(b, c, d),
    ta_bytes: (a) => new Uint8Array(a.buffer, a.byteOffset, a.length * a.BYTES_PER_ELEMENT),
    ta_blit_from_string: (a, b, c, d, e) => {
      for (let f = 0; f < e; f++) c[d + f] = string_get(a, b + f);
    },
    ta_blit_to_string: (a, b, c, d, e) => {
      for (let f = 0; f < e; f++) string_set(c, d + f, a[b + f]);
    },
    wrap_callback: (b) =>
      function (...a) {
        if (a.length === 0) a = [undefined];
        return caml_callback(b, a.length, a, 1);
      },
    wrap_callback_args: (b) =>
      function (...a) {
        return caml_callback(b, 1, [a], 0);
      },
    wrap_callback_strict: (c, b) =>
      function (...a) {
        a.length = c;
        return caml_callback(b, c, a, 0);
      },
    wrap_callback_unsafe: (b) =>
      function (...a) {
        return caml_callback(b, a.length, a, 2);
      },
    wrap_meth_callback: (b) =>
      function (...a) {
        a.unshift(this);
        return caml_callback(b, a.length, a, 1);
      },
    wrap_meth_callback_args: (b) =>
      function (...a) {
        return caml_callback(b, 2, [this, a], 0);
      },
    wrap_meth_callback_strict: (c, b) =>
      function (...a) {
        a.length = c;
        a.unshift(this);
        return caml_callback(b, c, a, 0);
      },
    wrap_meth_callback_unsafe: (b) =>
      function (...a) {
        a.unshift(this);
        return caml_callback(b, a.length, a, 2);
      },
    wrap_fun_arguments: (b) =>
      function (...a) {
        return b(a);
      },
    format_float: (prec, kind, sign, val) => {
      function fixed(x, p) {
        if (Math.abs(x) < 1.0) return x.toFixed(p);
        const exp = Number.parseInt(x.toString().split("+")[1]);
        if (exp > 20) {
          const e2 = exp - 20;
          x /= Math.pow(10, e2);
          let out = x + new Array(e2 + 1).join("0");
          if (p > 0) out += "." + new Array(p + 1).join("0");
          return out;
        }
        return x.toFixed(p);
      }
      let out;
      switch (kind) {
        case 0: {
          out = val.toExponential(prec);
          const n = out.length;
          if (out.charAt(n - 3) === "e") out = out.slice(0, n - 1) + "0" + out.slice(n - 1);
          break;
        }
        case 1:
          out = fixed(val, prec);
          break;
        case 2: {
          const p = prec ? prec : 1;
          out = val.toExponential(p - 1);
          const ei = out.indexOf("e");
          const exp = +out.slice(ei + 1);
          if (exp < -4 || val >= 1e21 || val.toFixed(0).length > p) {
            let k = ei - 1;
            while (out.charAt(k) === "0") k--;
            if (out.charAt(k) === ".") k--;
            out = out.slice(0, k + 1) + out.slice(ei);
            const n = out.length;
            if (out.charAt(n - 3) === "e") out = out.slice(0, n - 1) + "0" + out.slice(n - 1);
          } else {
            let g = p;
            if (exp < 0) {
              g -= exp + 1;
              out = val.toFixed(g);
            } else {
              while (((out = val.toFixed(g)), out.length > p + 1)) g--;
            }
            if (g) {
              let k = out.length - 1;
              while (out.charAt(k) === "0") k--;
              if (out.charAt(k) === ".") k--;
              out = out.slice(0, k + 1);
            }
          }
          break;
        }
      }
      return sign ? " " + out : out;
    },
    gettimeofday: () => Date.now() / 1000,
    gmtime: (a) => {
      const b = new Date(a * 1000);
      const c = b.getTime();
      const e = new Date(Date.UTC(b.getUTCFullYear(), 0, 1)).getTime();
      const d = Math.floor((c - e) / 86400000);
      return caml_alloc_tm(
        b.getUTCSeconds(),
        b.getUTCMinutes(),
        b.getUTCHours(),
        b.getUTCDate(),
        b.getUTCMonth(),
        b.getUTCFullYear() - 1900,
        b.getUTCDay(),
        d,
        false
      );
    },
    localtime: (a) => {
      const b = new Date(a * 1000);
      const c = b.getTime();
      const f = new Date(b.getFullYear(), 0, 1).getTime();
      const d = Math.floor((c - f) / 86400000);
      const e = new Date(b.getFullYear(), 0, 1);
      const g = new Date(b.getFullYear(), 6, 1);
      const h = Math.max(e.getTimezoneOffset(), g.getTimezoneOffset());
      return caml_alloc_tm(
        b.getSeconds(),
        b.getMinutes(),
        b.getHours(),
        b.getDate(),
        b.getMonth(),
        b.getFullYear() - 1900,
        b.getDay(),
        d,
        b.getTimezoneOffset() < h
      );
    },
    mktime: (a, b, c, d, e, f) => new Date(a, b, c, d, e, f).getTime(),
    random_seed: () => crypto.getRandomValues(new Int32Array(12)),
    open: vfsOpen,
    close: vfsClose,
    write: vfsWrite,
    read: vfsRead,
    file_size: vfsFileSize,
    register_channel: registerChannel,
    unregister_channel: unregisterChannel,
    channel_list: channelList,
    exit: (code) => {
      for (const entry of fds.values()) flushFd(entry);
      throw new MooncExit(code);
    },
    argv: () => ["moonc", ...args],
    on_windows: () => false,
    getenv: (k) => (Object.hasOwn(env, k) ? env[k] : undefined),
    system: () => 127,
    isatty: () => 0,
    time: () => performance.now(),
    getcwd: () => curCwd,
    chdir: (d) => {
      const next = normalizePath(d, curCwd);
      getAttrOrThrow(next, true, "chdir");
      curCwd = next;
    },
    mkdir: (p, mode) => {
      const abs = normalizePath(p, curCwd);
      const target = router.resolve(abs);
      if (!target) throw posixError("ENOENT", -2, "mkdir", abs);
      if (target.fs.exists(target.rel)) throw posixError("EEXIST", -17, "mkdir", abs);
      target.fs.mkdirp(target.rel, { mode: mode || 0o755 });
    },
    rmdir: (p) => {
      const abs = normalizePath(p, curCwd);
      const target = router.resolve(abs);
      if (!target || !target.fs.exists(target.rel)) throw posixError("ENOENT", -2, "rmdir", abs);
      target.fs.rm(target.rel);
    },
    unlink: (p) => {
      const abs = normalizePath(p, curCwd);
      if (captureWrites) {
        overlayWrites.delete(abs);
        overlayDeleted.add(abs);
        return;
      }
      const target = router.resolve(abs);
      if (!target || !target.fs.exists(target.rel)) throw posixError("ENOENT", -2, "unlink", abs);
      target.fs.rm(target.rel);
    },
    readdir: (p) => {
      const abs = normalizePath(p, curCwd);
      const target = router.resolveFollowingLinks(abs, true);
      if (!target) throw posixError("ENOENT", -2, "readdir", abs);
      return target.fs.list(target.rel);
    },
    stat: (p, large) => convertStat(getAttrOrThrow(normalizePath(p, curCwd), true, "stat"), large),
    lstat: (p, large) => convertStat(getAttrOrThrow(normalizePath(p, curCwd), false, "lstat"), large),
    fstat: (fd, large) => {
      const entry = fds.get(fd);
      if (!entry) throw posixError("EBADF", -9, "fstat", String(fd));
      flushFd(entry);
      return convertStat(getAttrOrThrow(entry.abs, true, "fstat"), large);
    },
    file_exists: (p) => {
      const abs = normalizePath(p, curCwd);
      if (captureWrites) {
        if (overlayDeleted.has(abs)) return 0;
        if (overlayWrites.has(abs)) return 1;
      }
      const target = router.resolveFollowingLinks(abs, true);
      if (!target) return +(abs === "/" || router.mounts.some((m) => m.prefix.startsWith(abs + "/")));
      return +target.fs.exists(target.rel);
    },
    is_directory: (p) => {
      const attr = getAttrOrThrow(normalizePath(p, curCwd), false, "lstat");
      return +(attr.type === "dir");
    },
    utimes: () => {},
    truncate: (p, len) => {
      const abs = normalizePath(p, curCwd);
      const n = Number(len);
      if (captureWrites) {
        const cur = overlayWrites.get(abs) ?? router.resolveFollowingLinks(abs, true)?.fs.readFile(router.resolveFollowingLinks(abs, true).rel) ?? new Uint8Array(0);
        const next = new Uint8Array(n);
        next.set(cur.subarray(0, Math.min(cur.length, n)));
        overlayWrites.set(abs, next);
        return;
      }
      const target = router.resolveFollowingLinks(abs, true);
      if (!target || !target.fs.exists(target.rel)) throw posixError("ENOENT", -2, "truncate", abs);
      const cur = target.fs.readFile(target.rel);
      const next = new Uint8Array(n);
      next.set(cur.subarray(0, Math.min(cur.length, n)));
      target.fs.writeFile(target.rel, next);
    },
    ftruncate: (fd, len) => {
      const entry = fds.get(fd);
      if (!entry) throw posixError("EBADF", -9, "ftruncate", String(fd));
      const n = Number(len);
      const next = new Uint8Array(n);
      next.set(entry.data.subarray(0, Math.min(entry.data.length, n)));
      entry.data = next;
      entry.dirty = true;
    },
    rename: (from, to) => {
      const absFrom = normalizePath(from, curCwd);
      const absTo = normalizePath(to, curCwd);
      if (captureWrites) {
        const data = overlayWrites.has(absFrom)
          ? overlayWrites.get(absFrom)
          : router.resolve(absFrom)?.fs.readFile(router.resolve(absFrom).rel);
        if (!data) throw posixError("ENOENT", -2, "rename", absFrom);
        overlayWrites.delete(absFrom);
        overlayDeleted.add(absFrom);
        overlayDeleted.delete(absTo);
        overlayWrites.set(absTo, data);
        return;
      }
      const tFrom = router.resolve(absFrom);
      const tTo = router.resolve(absTo);
      if (!tFrom || !tTo) throw posixError("ENOENT", -2, "rename", absFrom);
      if (tFrom.fs === tTo.fs) {
        tFrom.fs.move(tFrom.rel, tTo.rel);
      } else {
        tTo.fs.writeFile(tTo.rel, tFrom.fs.readFile(tFrom.rel));
        tFrom.fs.rm(tFrom.rel);
      }
    },
    throw: (a) => {
      throw a;
    },
    start_fiber: (a) => startFiberPromising(a),
    suspend_fiber: suspendFiber,
    resume_fiber: (a, b) => a(b),
    weak_new: (a) => new WeakRef(a),
    weak_deref: (a) => {
      const b = a.deref();
      return b === undefined ? null : b;
    },
    weak_map_new: () => new WeakMap(),
    map_new: () => new Map(),
    map_get: (a, b) => {
      const c = a.get(b);
      return c === undefined ? null : c;
    },
    map_set: (a, b, c) => a.set(b, c),
    map_delete: (a, b) => a.delete(b),
    log: (a) => {
      const bytes = textEncoder.encode(String(a) + "\n");
      stdoutChunks.push(bytes);
      if (onStdout) onStdout(bytes);
    },
  };

  const imports = {
    Math: MATH_IMPORTS,
    bindings,
    js: {},
    "wasm:js-string": STRING_BUILTINS_FALLBACK,
    "wasm:text-decoder": STRING_BUILTINS_FALLBACK,
    "wasm:text-encoder": STRING_BUILTINS_FALLBACK,
    env: {},
  };

  const instance = await WebAssembly.instantiate(module, imports);
  const exports = instance.exports;
  ({
    caml_callback,
    caml_alloc_tm,
    caml_alloc_stat,
    caml_start_fiber,
    caml_handle_uncaught_exception,
    caml_buffer,
    caml_extract_string,
    string_get,
    string_set,
  } = exports);

  camlBufView = caml_buffer?.buffer;
  camlBufArr = camlBufView && new Uint8Array(camlBufView, 0, camlBufView.length);
  startFiberPromising = WebAssembly?.promising && caml_start_fiber ? WebAssembly.promising(caml_start_fiber) : caml_start_fiber;
  const initFn = WebAssembly?.promising && exports._initialize ? WebAssembly.promising(exports._initialize) : exports._initialize;

  let exitCode = 0;
  try {
    await initFn();
  } catch (err) {
    if (err instanceof MooncExit) {
      exitCode = err.code;
    } else {
      try {
        caml_handle_uncaught_exception?.(err);
      } catch (err2) {
        if (err2 instanceof MooncExit) {
          exitCode = err2.code;
        } else {
          const msg = textEncoder.encode((err2?.stack || err?.stack || String(err)) + "\n");
          stderrChunks.push(msg);
          if (onStderr) onStderr(msg);
          exitCode = 1;
        }
      }
    }
  } finally {
    for (const entry of fds.values()) flushFd(entry);
    fds.clear();
  }

  const concat = (chunks) => {
    const total = chunks.reduce((s, c) => s + c.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.length;
    }
    return out;
  };

  return {
    exitCode,
    stdout: concat(stdoutChunks),
    stderr: concat(stderrChunks),
    durationMs: performance.now() - tStart,
    writtenFiles: overlayWrites,
  };
}
