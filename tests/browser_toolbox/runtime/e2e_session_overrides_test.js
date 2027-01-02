// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { updateSessionFromAction } from "../../e2e/core/e2e_browser_toolbox.js";

function actionPage(sendMessage) {
  return {
    async evaluate(fn, ...args) {
      const previous = globalThis.chrome;
      globalThis.chrome = { runtime: { sendMessage } };
      try {
        return await fn(...args);
      } finally {
        if (previous === undefined) delete globalThis.chrome;
        else globalThis.chrome = previous;
      }
    },
  };
}

Deno.test("模拟后台换代时动作页会话消息仍依次清空、停用和恢复", async () => {
  let generation = 1;
  let overrides = { wheel: false };
  const calls = [];
  const action = actionPage((request) => {
    calls.push({ generation, request });
    if (request.action === "restore") overrides = {};
    else overrides = { ...overrides, ...request.patch };
    return Promise.resolve({ ok: true });
  });

  await updateSessionFromAction(action, true);
  assert.deepEqual(overrides, {});
  await updateSessionFromAction(action, false);
  assert.deepEqual(overrides, { enabled: false });
  generation = 2;
  await updateSessionFromAction(action, true);
  assert.deepEqual(overrides, {});
  await updateSessionFromAction(action, false);
  assert.deepEqual(overrides, { enabled: false });
  await updateSessionFromAction(action, true);
  assert.deepEqual(overrides, {});
  assert.deepEqual(calls, [
    { generation: 1, request: { handler: "browserToolbox.updateSession", action: "restore" } },
    {
      generation: 1,
      request: {
        handler: "browserToolbox.updateSession",
        action: "patch",
        patch: { enabled: false },
      },
    },
    { generation: 2, request: { handler: "browserToolbox.updateSession", action: "restore" } },
    {
      generation: 2,
      request: {
        handler: "browserToolbox.updateSession",
        action: "patch",
        patch: { enabled: false },
      },
    },
    { generation: 2, request: { handler: "browserToolbox.updateSession", action: "restore" } },
  ]);
});

Deno.test("会话消息失败或无回复时直接报错且不重试", async () => {
  for (
    const failure of [
      { ok: false, code: "SESSION_UPDATE_FAILED" },
      undefined,
      new Error("消息传输失败"),
    ]
  ) {
    let calls = 0;
    const action = actionPage(() => {
      calls++;
      return failure instanceof Error ? Promise.reject(failure) : Promise.resolve(failure);
    });
    await assert.rejects(
      updateSessionFromAction(action, false),
      failure instanceof Error ? /消息传输失败/ : /更新会话覆盖失败/,
    );
    assert.equal(calls, 1);
  }
});
