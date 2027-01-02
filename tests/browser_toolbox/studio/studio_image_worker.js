// SPDX-License-Identifier: GPL-3.0-or-later
// 独立运行环境共享原生锁，不能通过页面内存变量伪造互斥。
import { runImageTask } from "../../../pages/tools/studio/shared/image/index.js";
const wait = runImageTask(() => postMessage("已进入"));
const { held, pending } = await navigator.locks.query();
const name = "BrowserToolbox.studio.image";
postMessage([
  held.find((item) => item.name === name)?.clientId,
  pending.find((item) => item.name === name)?.clientId,
]);
await wait;
