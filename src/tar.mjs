/**
 * Minimal zero-dependency POSIX ustar tar + gzip utilities for browser and Node.js.
 */

const textDecoder = new TextDecoder("utf-8");

export async function gunzip(bytes) {
  const ds = new DecompressionStream("gzip");
  const stream = new Blob([bytes]).stream().pipeThrough(ds);
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

/**
 * Parse an uncompressed ustar tar archive into [{ path, data, mode, type }].
 */
export function parseTar(buf) {
  const entries = [];
  let off = 0;
  const len = buf.length;

  const readStr = (start, maxLen) => {
    let end = start;
    const limit = Math.min(start + maxLen, len);
    while (end < limit && buf[end] !== 0) end++;
    return textDecoder.decode(buf.subarray(start, end));
  };

  while (off + 512 <= len) {
    // Check for zero block
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (buf[off + i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const name = readStr(off, 100);
    const modeStr = readStr(off + 100, 8).trim();
    const sizeStr = readStr(off + 124, 12).trim();
    const typeFlag = buf[off + 156];
    const prefix = readStr(off + 345, 155);

    const mode = parseInt(modeStr, 8) || 0o644;
    const size = parseInt(sizeStr, 8) || 0;
    const fullPath = prefix ? `${prefix}/${name}` : name;

    off += 512;
    const data = buf.subarray(off, off + size);
    const padded = Math.ceil(size / 512) * 512;
    off += padded;

    if (typeFlag === 0x35) {
      // '5' directory
      entries.push({ path: fullPath, type: "dir", mode, data: new Uint8Array(0) });
    } else if (typeFlag === 0 || typeFlag === 0x30) {
      // '0' or '\0' regular file
      entries.push({ path: fullPath, type: "file", mode, data: new Uint8Array(data) });
    }
  }
  return entries;
}

export async function extractTarGzToMemoryFs(gzBytes, memFs, { onProgress } = {}) {
  const raw = await gunzip(gzBytes);
  const entries = parseTar(raw);
  let count = 0;
  for (const e of entries) {
    const p = "/" + e.path.replace(/^\/+/, "");
    if (e.type === "dir") {
      memFs.mkdirp(p, { mode: e.mode });
    } else {
      memFs.writeFile(p, e.data, { mode: e.mode });
    }
    count++;
    if (onProgress && count % 100 === 0) onProgress(count, entries.length);
  }
  if (onProgress) onProgress(entries.length, entries.length);
  return entries.length;
}
