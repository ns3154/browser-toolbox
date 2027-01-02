// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import { withView } from "../../e2e/studio/journeyChecks/view.js";
import { chapter, ocr, order } from "../../e2e/studio/01/sample.js";
import { lines } from "../../e2e/studio/12/fixture.js";
import { pair, sql } from "../../e2e/studio/13/fixture.js";
import { mount as note } from "../../../pages/tools/studio/markdown_edit/index.js";
import { mount as code } from "../../../pages/tools/studio/code_format/index.js";
import { calculate, defaults } from "../../../pages/tools/studio/text_batch/model.js";
import { indexLog, selection } from "../../../pages/tools/studio/log_view/model.js";
import { mount as restore } from "../../../pages/tools/studio/sql_restore/index.js";
import { mount as mask } from "../../../pages/tools/studio/data_mask/index.js";
import { createHistory } from "../../../pages/tools/studio/shared/history.js";
import { createLifecycle } from "../../../pages/tools/studio/shared/lifecycle.js";
import { createHandoff } from "../../../pages/tools/studio/shared/handoff/index.js";
import { apply, prepare, stateOf } from "../../../pages/tools/studio/shared/transfer.js";

// 仅模拟本页两端的后台授权与用户选择，不替换路由、事务、目标视图或回执。
globalThis.chrome = {
  runtime: {
    sendMessage: ({ handler, toolId }) =>
      Promise.resolve({
        ok: handler === "browserToolbox.toolStatus" && BrowserToolboxToolRegistry.isActive(toolId),
      }),
  },
};
async function ready(get, selector) {
  for (let i = 0; i < 300; i++) {
    const item = get(selector);
    if (item && !item.disabled) return item;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("未就绪 " + selector);
}
function edit(input, text) {
  input.value = text;
  input.dispatchEvent(
    new input.ownerDocument.defaultView.InputEvent("input", {
      bubbles: true,
      inputType: "insertFromPaste",
    }),
  );
}
async function logs(numbers, target) {
  const file = new Blob([lines.join("\n")]);
  return await selection({ file, index: await indexLog(file) }, numbers, target);
}
const numbers = [12, 18, 19, 20, 21, 22];
const raw = numbers.map((n) => lines[n - 1]).join("\n");
const scenarios = [
  ["G2", "text.batch", "code.format", code, () => {
    const A = { text: "1042\n1048\n1042\n1051" };
    const result = calculate({
      A,
      B: { text: "" },
      o: { ...defaults, op: "ListA", sql: "Number" },
    });
    return { kind: "code", language: "sql", text: result.sql.text };
  }, "IN (1042, 1048, 1051)"],
  ["G3", "log.view", "sql.restore", restore, () => logs([14, 15], "sql.restore"), pair],
  ["G3", "log.view", "data.mask", mask, () => logs(numbers, "data.mask"), raw],
  [
    "G4",
    "page.markdown",
    "markdown.edit",
    note,
    () => ({ kind: "markdown", text: chapter }),
    chapter,
  ],
  ["G5", "image.ocr", "markdown.edit", note, () => ({ kind: "text", text: ocr }), ocr],
];
for (const [group, from, to, mount, make, expected] of scenarios) {
  Deno.test(
    group + " " + from + " → " + to + " 本页真实事务、已有目标取消与来源失效",
    () =>
      withView(to, mount, async ({ session, get, copies }) => {
        const data = await make();
        assert.equal(data.text, expected);
        const original = structuredClone(data);
        const md = mount === note;
        const input = get(
          md
            ? ".s01-source"
            : mount === code
            ? ".s02-source"
            : mount === restore
            ? ".s13-source"
            : ".s14-input",
        );
        const at = order.indexOf("\n- [ ] 与财务");
        if (group === "G5") {
          edit(input, order);
          input.setSelectionRange(at, at);
          input.dispatchEvent(new input.ownerDocument.defaultView.Event("select"));
          assert.equal(session.view.inspectInput().line, 10);
        }
        let decision, summary, writes = 0;
        // 预览与发送同取来源历史的当前选段。相邻文字不得随正文传出。
        const buffer = createHistory({
          text: "前" + data.text + "后",
          start: 1,
          end: 1 + data.text.length,
        });
        const version = createLifecycle(from, session.ctx.signal, () => true);
        const state = () => {
          const { input, selection } = version.revision();
          const { start, end } = buffer.value;
          return { revision: input, selectionRevision: selection, position: [start, end] };
        };
        const source = createHandoff({ toolId: from, getState: state });
        const target = createHandoff({
          toolId: to,
          getState: (slot) => stateOf(session, slot),
          inspect(info) {
            summary = info;
            return decision();
          },
          prepare: (slice, options) => prepare(session, slice, options),
          apply(slice, options) {
            writes++;
            return apply(session, slice, options);
          },
        });
        async function send(action) {
          decision = action;
          summary = null;
          const before = buffer.value;
          const text = before.text.slice(before.start, before.end);
          assert.equal(text, expected);
          const { revision, selectionRevision } = state();
          const result = await source.send(to, {
            ...data,
            text,
            sourceRevision: revision,
            selectionRevision,
          }, { target });
          assert.deepEqual(buffer.value, before);
          assert(summary, result.code);
          assert.equal(summary.chars, [...expected].length);
          assert.equal(summary.preview, group === "G5" ? ocr : "");
          assert.deepEqual(summary.range, original.range);
          assert.deepEqual(data, original);
          return result;
        }
        async function refuse() {
          const before = stateOf(session, "input"), text = input.value, n = writes;
          assert(before.occupied);
          assert.equal((await send(() => false)).code, "CANCELLED");
          assert.equal(
            (await send(() => {
              buffer.push({ text: "已修改" });
              version.changed();
              buffer.undo();
              version.changed();
              return { mode: md ? "below" : "replace" };
            })).code,
            "STALE_RESULT",
          );
          assert.equal(
            (await send(() => {
              const { start, end } = buffer.value;
              buffer.setSelection(0, 0);
              version.changed("selection");
              buffer.setSelection(start, end);
              version.changed("selection");
              return { mode: md ? "below" : "replace" };
            })).code,
            "SELECTION_LOST",
          );
          if (md) assert.equal((await send(() => ({ mode: "replace" }))).code, "TARGET_DIRTY");
          assert.equal(writes, n);
          assert.deepEqual(stateOf(session, "input"), before);
          assert.equal(input.value, text);
        }
        try {
          if (group === "G5") {
            await refuse();
            assert.equal(
              (await send(() => {
                input.setSelectionRange(0, 0);
                input.dispatchEvent(new input.ownerDocument.defaultView.Event("select"));
                return { mode: "below" };
              })).code,
              "TARGET_CHANGED",
            );
            assert.equal(input.value, order);
            assert.equal(writes, 0);
            input.setSelectionRange(at, at);
            input.dispatchEvent(new input.ownerDocument.defaultView.Event("select"));
          }
          const ok = await send(() => ({ mode: group === "G5" ? "below" : "replace" }));
          assert(ok.ok, ok.code);
          assert((await source.query(ok.transferId)).ok);
          assert((await target.query(ok.transferId)).ok);
          assert.equal(writes, 1);
          if (mount === mask) {
            const review = await ready(get, ".s14-review");
            get(".s14-reveal").click();
            assert.equal(
              [...get(".s14-source").querySelectorAll(".s14-line")].map((e) => e.textContent).join(
                "\n",
              ),
              raw,
            );
            review.focus();
            review.click();
            get(".s14-copy").click();
            assert.deepEqual(copies, [raw.replaceAll("lin@", "l***@")]);
          } else if (mount === restore) {
            assert.equal(input.value, pair);
            (await ready(get, ".s13-copy-one")).click();
            assert.deepEqual(copies, [sql]);
          } else if (mount === code) {
            assert.equal(input.value, expected);
            edit(
              input,
              "select * from orders where id " +
                input.value.replace("IN", "in").replaceAll(", ", ","),
            );
            get("#s02-format").click();
            (await ready(get, "#s02-copy")).click();
            assert.deepEqual(copies, [
              "SELECT *\nFROM orders\nWHERE id IN (\n    1042, 1048, 1051\n)",
            ]);
          } else {
            let text = group === "G5" ? order.slice(0, at) + "\n" + ocr + order.slice(at) : chapter;
            assert.equal(input.value, text);
            if (group === "G4") {
              text +=
                "\n\n### 我的接入笔记\n- [ ] 按 limit=100 分批导出\n- [ ] 游标过期时从首页重新查询";
              edit(input, text);
              assert.equal(text.split("\n").length, 32);
            } else assert.deepEqual([text.split("\n").length, [...text].length], [30, 400]);
            get("#s01-copysource").click();
            assert.deepEqual(copies, [text]);
            if (group === "G5") {
              get("#s01-undoinsert").click();
              assert.equal(input.value, order);
              assert(session.view.inspectInput().dirty);
              get("#s01-redo").click();
              assert.equal(input.value, text);
            }
          }
          if (group !== "G5") await refuse();
          assert.deepEqual(await make(), original);
        } finally {
          target.dispose();
          source.dispose();
        }
      }),
  );
}
