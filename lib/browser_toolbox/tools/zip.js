// SPDX-License-Identifier: GPL-3.0-or-later
// Markdown 工作台与网页图片按需加载同一个 ZIP 写入器，不接收外部压缩文件。
(function () {
  const encoder = new TextEncoder();
  const MAX_ZIP = 96 * 1024 * 1024;

  function validPath(path) {
    return typeof path === "string" && path.length <= 512 &&
      // deno-lint-ignore no-control-regex -- 归档路径必须排除全部 ASCII 控制字符。
      !/[\u0000-\u001f\u007f\\]/.test(path) &&
      !path.startsWith("/") &&
      !path.split("/").some((part) => !part || part === "." || part === "..");
  }

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function header(size, fields) {
    const bytes = new Uint8Array(size);
    const view = new DataView(bytes.buffer);
    for (const [offset, value, width] of fields) {
      if (width === 2) view.setUint16(offset, value, true);
      else view.setUint32(offset, value, true);
    }
    return bytes;
  }

  /** ZIP32 STORE：仅写内部生成的路径，不读取或解包外来归档。 */
  function writeZip(entries) {
    if (!Array.isArray(entries) || !entries.length || entries.length > 65535) {
      throw new Error("ZIP_ENTRIES");
    }
    const chunks = [];
    const central = [];
    const paths = new Set();
    let offset = 0;
    for (const entry of entries) {
      if (!validPath(entry.path) || paths.has(entry.path) || !(entry.bytes instanceof Uint8Array)) {
        throw new Error("ZIP_PATH");
      }
      paths.add(entry.path);
      const name = encoder.encode(entry.path);
      const bytes = entry.bytes;
      if (name.length > 65535 || bytes.length > 0xffffffff) throw new Error("ZIP_LIMIT");
      // 超限在计算 CRC 及写入任何大块之前拒绝。
      if (offset + 30 + name.length + bytes.length > MAX_ZIP) throw new Error("ZIP_LIMIT");
      const crc = crc32(bytes);
      const local = header(30, [
        [0, 0x04034b50, 4],
        [4, 20, 2],
        [6, 0x800, 2],
        [8, 0, 2],
        [10, 0, 2],
        [12, 33, 2],
        [14, crc, 4],
        [18, bytes.length, 4],
        [22, bytes.length, 4],
        [26, name.length, 2],
        [28, 0, 2],
      ]);
      const directory = header(46, [
        [0, 0x02014b50, 4],
        [4, 20, 2],
        [6, 20, 2],
        [8, 0x800, 2],
        [10, 0, 2],
        [12, 0, 2],
        [14, 33, 2],
        [16, crc, 4],
        [20, bytes.length, 4],
        [24, bytes.length, 4],
        [28, name.length, 2],
        [30, 0, 2],
        [32, 0, 2],
        [34, 0, 2],
        [36, 0, 2],
        [38, 0, 4],
        [42, offset, 4],
      ]);
      chunks.push(local, name, bytes);
      central.push(directory, name);
      offset += local.length + name.length + bytes.length;
      if (offset > MAX_ZIP || offset > 0xffffffff) throw new Error("ZIP_LIMIT");
    }
    const centralSize = central.reduce((total, chunk) => total + chunk.length, 0);
    const end = header(22, [
      [0, 0x06054b50, 4],
      [4, 0, 2],
      [6, 0, 2],
      [8, entries.length, 2],
      [10, entries.length, 2],
      [12, centralSize, 4],
      [16, offset, 4],
      [20, 0, 2],
    ]);
    if (offset + centralSize + end.length > MAX_ZIP) throw new Error("ZIP_LIMIT");
    return [...chunks, ...central, end];
  }

  globalThis.BrowserToolboxZip = Object.freeze({ writeZip });
})();
