// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { prepareArchiveTransfer } from "../../../pages/tools/markdown/archive_view.js";

Deno.test("ZIP 传输复用同一图片的副本，失败后仍可用原件重试", () => {
  const bytes = Uint8Array.of(1, 2, 3, 4);
  const results = Array.from({ length: 20 }, (_, index) => ({ id: index + 1, bytes }));
  for (let attempt = 0; attempt < 2; attempt++) {
    const { entries, transfers } = prepareArchiveTransfer(results);
    assert.equal(transfers.length, 1);
    assert.equal(transfers[0].byteLength, 4);
    const received = structuredClone(entries, { transfer: transfers });
    assert.equal(entries[0].bytes.byteLength, 0);
    assert.deepEqual([...bytes], [1, 2, 3, 4]);
    assert.deepEqual(received, results);
    assert.ok(received.every((entry) => entry.bytes === received[0].bytes));
  }
});

Deno.test("ZIP 传输区分同一缓冲区的不同片段，保留缺失项", () => {
  const bytes = Uint8Array.of(1, 2, 3, 4);
  const results = [
    { id: 1, bytes: bytes.subarray(0, 2) },
    { id: 2, bytes: bytes.subarray(2, 4) },
    { id: 3, state: "missing" },
  ];
  const { entries, transfers } = prepareArchiveTransfer(results);
  assert.deepEqual(transfers.map((buffer) => buffer.byteLength), [2, 2]);
  assert.deepEqual(structuredClone(entries, { transfer: transfers }), results);
});
