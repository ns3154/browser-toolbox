// SPDX-License-Identifier: GPL-3.0-or-later
import { indexLog } from "./model.js";

self.onmessage = async ({ data: file }) => {
  try {
    let last = 0;
    const index = await indexLog(file, {
      progress(done) {
        if (done - last >= 1048576) {
          last = done;
          self.postMessage({ done });
        }
      },
    });
    self.postMessage({ index }, index.blocks.map((b) => b.buffer));
  } catch (error) {
    self.postMessage({ code: error.code || "READ_FAILED" });
  }
};
