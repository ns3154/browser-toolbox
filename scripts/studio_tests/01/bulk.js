// SPDX-License-Identifier: GPL-3.0-or-later

// 复用 01 的真实文稿和隔离剪贴板。只观察事件，不代替浏览器执行编辑。
export async function checkBulk(ctx, source) {
  const { page } = ctx;
  const original = await page.$eval(source, (e) => e.value);
  const start = original.indexOf("\n"), end = original.trimEnd().lastIndexOf("\n") + 1;
  ctx.assert(start > 0 && end > start + 1 && end < original.length, "反选跨行且两端都有原文");
  const left = original.slice(0, start), right = original.slice(end);
  const chunk = ("😀" + "x".repeat(92) + "中\n").repeat(1024);
  ctx.equal(new TextEncoder().encode(chunk).length, 100 * 1024, "剪贴板样本恰好 100 KiB");
  const check = async (text, from, to, label) => {
    const state = await page.$eval(source, (e, expected) => [
      e.value === expected,
      e.selectionStart,
      e.selectionEnd,
      e.selectionStart === e.selectionEnd ? null : e.selectionDirection,
      document.activeElement === e && !e.disabled && !e.readOnly,
    ], text);
    ctx.equal(state, [true, from, to, from === to ? null : "backward", true], label);
    return state[0];
  };
  const shortcut = async (key) => {
    await page.keyboard.down("Control");
    try {
      await page.keyboard.press(key);
    } finally {
      await page.keyboard.up("Control");
    }
  };
  await page.focus(source);
  await page.$eval(source, (e, a, b) => e.setSelectionRange(a, b, "backward"), start, end);
  await check(original, start, end, "粘贴前反向选区与全文");
  const observer = await page.evaluateHandle(observeInput, source);
  const mark = (phase) => observer.evaluate((o, next) => o.mark(next), phase);
  const session = await page.createCDPSession();
  try {
    const clipboard = await ctx.clipboard(async () => {
      await page.evaluate((text) => navigator.clipboard.writeText(text), chunk);
      await shortcut("v");
    });
    ctx.assert(clipboard === chunk, "隔离剪贴板回读 100 KiB 逐字一致");
    const paste = await observer.evaluate((o) => o.events);
    ctx.equal(
      paste.map(([type]) => type),
      ["paste", "insertFromPaste"],
      "可信粘贴及 beforeinput 各一次",
    );
    const pasted = left + chunk + right, caret = start + chunk.length;
    await check(pasted, caret, caret, "100 KiB 粘贴仅替换反选段且光标落在后缀之前");
    await mark("undoPaste");
    await shortcut("z");
    await check(original, start, end, "一次撤销完整恢复原文、反向选区及活动端");
    const [, length, prevented, cancelable] = paste[1];
    ctx.assert(length === null || length === chunk.length, "浏览器提供的粘贴数据长度完整");
    ctx.equal(
      prevented,
      cancelable && length === chunk.length,
      "粘贴接管条件 " + JSON.stringify(paste[1]),
    );
    await mark("redoPaste");
    await shortcut("y");
    await check(pasted, caret, caret, "重做还原完整粘贴与折叠光标");
    await mark("typing");
    await page.keyboard.type("ab");
    await check(left + chunk + "ab" + right, caret + 2, caret + 2, "连续键入不覆盖后缀");
    await mark("ime");
    await session.send("Input.imeSetComposition", {
      text: "pin",
      selectionStart: 3,
      selectionEnd: 3,
    });
    ctx.assert(await page.$eval("#s01-undo", (e) => e.disabled), "组字期间冻结撤销");
    await mark("commit");
    await page.keyboard.sendCharacter("拼");
    const committed = await check(
      left + chunk + "ab拼" + right,
      caret + 3,
      caret + 3,
      "组合结束只提交一次",
    );
    await mark("undoIME");
    await shortcut("z");
    await check(left + chunk + "ab" + right, caret + 2, caret + 2, "撤销组字保留之前连续键入");
    await mark("select");
    const line = "W".repeat(4096);
    await page.$eval(source, (e) => e.select());
    await mark("longLine");
    await page.keyboard.sendCharacter(line);
    const events = await observer.evaluate((o) => o.events);
    const geometry = await page.$eval(source, async (e) => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const padding = parseFloat(getComputedStyle(e).paddingRight);
      return {
        left: e.scrollLeft,
        width: e.clientWidth,
        total: e.scrollWidth,
        padding,
        start: e.selectionStart,
        end: e.selectionEnd,
        focused: document.activeElement === e,
      };
    });
    const { left: offset, width, total, padding } = geometry;
    console.log("01 横向光标", JSON.stringify(geometry));
    // 各项独立留证，最后重新抛出首个失败，避免频次异常遮挡横滚故障。
    const failures = [];
    for (
      const verify of [
        () =>
          ctx.equal(events.map(([type]) => type).filter((type) => type.startsWith("composition")), [
            "compositionstart",
            "compositionend",
          ], "可信组字开始和结束各一次"),
        () =>
          ctx.equal(
            events.at(-1),
            ["insertText", line.length, true, true],
            "可信大段键入走可取消 beforeinput",
          ),
        () => check(line, line.length, line.length, "全选后键入长行且光标折叠到末尾"),
        () =>
          ctx.assert(
            total > width && offset + width >= total - padding,
            "长行键入后末尾光标在横向可见范围内",
          ),
      ]
    ) {
      try {
        await verify();
      } catch (error) {
        failures.push(error);
      }
    }
    // 用独立原生文本框的前缀宽度校验中间位置，不复用产品的排版算法。
    const visible = async (text, position, label) => {
      await check(text, position, position, label + "全文与选区");
      const state = await page.$eval(source, async (e) => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const prefix = e.cloneNode(false);
        prefix.removeAttribute("id");
        prefix.style.visibility = "hidden";
        prefix.value = e.value.slice(0, e.selectionStart);
        e.after(prefix);
        try {
          const x = prefix.scrollWidth - parseFloat(getComputedStyle(prefix).paddingRight);
          return { x, left: e.scrollLeft, width: e.clientWidth, total: e.scrollWidth };
        } finally {
          prefix.remove();
        }
      });
      console.log("01 " + label, JSON.stringify(state));
      ctx.assert(
        state.x > state.width && state.x + state.width < state.total &&
          state.left <= state.x && state.x < state.left + state.width,
        label + "活动端横向可见",
      );
    };
    try {
      const at = 1024, mixed = "中😀e\u0301\t".repeat(720) + "尾";
      const changed = line.slice(0, at) + mixed + line.slice(at);
      await mark("middle");
      await page.$eval(source, (e, pos) => e.setSelectionRange(pos, pos), at);
      await page.keyboard.sendCharacter(mixed);
      await visible(changed, at + mixed.length, "混合文字中插");
      await mark("undoMiddle");
      await shortcut("z");
      await visible(line, at, "撤销中插");
      await mark("redoMiddle");
      await shortcut("y");
      await visible(changed, at + mixed.length, "重做中插");
    } catch (error) {
      failures.push(error);
    }
    try {
      const controls = await compareNative(ctx);
      const editor = await observer.evaluate(({ trace, matches }) => ({
        trace: trace.filter(([phase, type, kind]) =>
          phase === "ime" || phase === "commit" ||
          type.startsWith("composition") || kind === "insertCompositionText"
        ),
        matches,
      }));
      verifyIME(ctx, { ...editor, committed }, controls);
    } catch (error) {
      console.log("01 原生对照异常", error.name);
      failures.push(error);
    }
    if (failures.length) throw failures[0];
  } finally {
    console.log(
      "01 输入时序",
      JSON.stringify(
        await observer.evaluate((o) => {
          o.stop();
          return o.trace;
        }),
      ),
    );
    await observer.dispose();
    await session.detach();
  }
}

// 两边共用采集格式，各自在自己的文档中收集，不合并计数。
function observeInput(selector) {
  const area = document.querySelector(selector), events = [];
  const controller = new AbortController();
  const trace = [], observed = new WeakMap();
  let phase = "paste";
  const matches = [];
  const signal = controller.signal;
  // 捕获时记顺序，目标监听时读取取消状态。仅保留类型、长度和标志。
  for (
    const type of [
      "blur",
      "paste",
      "beforeinput",
      "input",
      "compositionstart",
      "compositionupdate",
      "compositionend",
    ]
  ) {
    document.addEventListener(type, (event) => {
      if (event.target !== area) return;
      const kind = type === "beforeinput" || type === "input" ? event.inputType : null;
      const length = event.data?.length ?? null;
      const row = [
        phase,
        type,
        kind,
        length,
        event.isTrusted,
        event.isComposing ?? null,
        event.cancelable,
        event.defaultPrevented,
        false,
      ];
      trace.push(row);
      if (phase === "ime" || phase === "commit") {
        const expected = type === "compositionstart" ? "" : phase === "ime" ? "pin" : "拼";
        matches.push(type === "blur" ? event.data === undefined : event.data === expected);
      }
      const item = [kind || type, length, event.defaultPrevented, event.cancelable];
      observed.set(event, { row, item });
      // 先保留全部组字边界供原次数断言使用，可信位由完整时序单独逐项核验。
      if (
        type === "compositionstart" || type === "compositionend" ||
        (event.isTrusted && !["input", "compositionupdate", "blur"].includes(type))
      ) events.push(item);
    }, { capture: true, signal });
    area.addEventListener(type, (event) => {
      const pair = observed.get(event);
      if (!pair) return;
      pair.row[8] = true;
      pair.row[7] = pair.item[2] = event.defaultPrevented;
    }, { signal });
  }
  return { events, trace, matches, mark: (next) => phase = next, stop: () => controller.abort() };
}

// 固定 CFT 实测协议，不能只看两个样本是否相同，否则共同缺失也可能通过。
export function verifyIME(ctx, editor, controls) {
  const expected = [
    ["ime", "compositionstart", null, 0, true, null, true, false, true],
    ["ime", "compositionupdate", null, 3, true, null, true, false, true],
    ["ime", "beforeinput", "insertCompositionText", 3, true, true, false, false, true],
    ["ime", "input", "insertCompositionText", 3, true, true, false, false, true],
    ["commit", "compositionupdate", null, 1, true, null, true, false, true],
    ["commit", "beforeinput", "insertCompositionText", 1, true, true, false, false, true],
    ["commit", "input", "insertCompositionText", 1, true, true, false, false, true],
    ["commit", "compositionend", null, 1, false, null, true, false, true],
  ];
  const blur = ["commit", "blur", null, null, true, null, false, false, true];
  ctx.equal(controls.map((c) => c.path), ["commit", "tab"], "原生两路径各一次");
  for (const control of controls) {
    const rows = control.path === "tab" ? [...expected, blur] : expected;
    ctx.equal(control.committed, true, control.path + " 原生结果恰为拼");
    ctx.equal(control.trace, rows, control.path + " 原生完整输入时序");
    ctx.equal(control.matches, rows.map(() => true), control.path + " 原生候选逐字一致");
  }
  ctx.equal(editor.committed, controls[0].committed, "编辑器完整提交结果与原生一致");
  ctx.equal(editor.trace, controls[0].trace, "编辑器与原生直接提交逐事件一致");
  ctx.equal(editor.matches, controls[0].matches, "编辑器候选逐字一致");
}

async function compareNative(ctx) {
  const page = await ctx.newPage();
  try {
    const session = await page.createCDPSession();
    const controls = [];
    for (const path of ["commit", "tab"]) {
      await page.setContent("<textarea></textarea><button>完成</button>");
      const log = await page.evaluateHandle(observeInput, "textarea");
      await page.focus("textarea");
      await log.evaluate((o) => o.mark("ime"));
      const compose = (text) =>
        session.send("Input.imeSetComposition", {
          text,
          selectionStart: text.length,
          selectionEnd: text.length,
        });
      await compose("pin");
      await log.evaluate((o) => o.mark("commit"));
      if (path === "commit") await page.keyboard.sendCharacter("拼");
      else {
        await compose("拼");
        await page.keyboard.press("Tab");
      }
      const committed = await page.$eval("textarea", (e) => e.value === "拼");
      const { trace, matches } = await log.evaluate((o) => {
        o.stop();
        return { trace: o.trace, matches: o.matches };
      });
      const rows = trace.filter(([, type]) => type !== "beforeinput")
        .map(([, type, , length, trusted]) => [type, trusted, length]);
      console.log("01 原生对照", JSON.stringify({ path, committed, rows, trace, matches }));
      controls.push({ path, committed, trace, matches });
      await log.dispose();
    }
    await session.detach();
    return controls;
  } finally {
    await page.close();
  }
}
