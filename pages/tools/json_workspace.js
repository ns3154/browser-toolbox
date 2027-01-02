// SPDX-License-Identifier: GPL-3.0-or-later
import { choose } from "./studio/shared/dialogs.js";
import { isValueRange } from "./studio/shared/data/selection.js";
import { createJsonTree, nodeCountLabel } from "./json_tree_view.js";
import {
  action,
  codeResult,
  divider,
  group,
  inputPane,
  liveResult,
  mountPanes,
  node,
  panel,
  restoreButton,
  resultActions,
  segments,
  selectControl,
  t,
} from "./workbench_view.js";

const formatter = globalThis.BrowserToolboxDocumentFormatters;

function highlightJson(target, source) {
  const tokens = /"(?:\\.|[^"\\])*"|true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  const keySuffix = /\s*:/y;
  const fragment = document.createDocumentFragment();
  let end = 0;
  for (const match of source.matchAll(tokens)) {
    const [value] = match;
    fragment.append(source.slice(end, match.index));
    end = match.index + value.length;
    keySuffix.lastIndex = end;
    const type = value.startsWith('"')
      ? (keySuffix.test(source) ? "key" : "string")
      : /^[tfn]/.test(value)
      ? "literal"
      : "number";
    fragment.append(node("span", `token-${type}`, value));
  }
  fragment.append(source.slice(end));
  target.append(fragment);
}

// 每次点击都重新读取原稿。选段解析失败时禁止回退到整稿，避免带出无关内容。
function addJsonHandoff(ctx, input) {
  if (!ctx.handoff) return;
  const routes = [
    ["json.diff", "A", "studioDDiffA"],
    ["json.diff", "B", "studioDDiffB"],
    ["json.extract", "input", "studioDExtract"],
    ["json.entity", "sample", "studioDEntity"],
  ].filter(([id]) => ctx.canHandoff?.(id) !== false);
  if (!routes.length) return;
  const target = selectControl(
    t("studioDTarget"),
    routes.map(([, , key], index) => [String(index), t(key)]),
    "0",
    "json-send-target",
  );
  const editor = input.input;
  let selection = [editor.selectionStart, editor.selectionEnd];
  function trackSelection() {
    const { selectionStart, selectionEnd } = editor;
    if (selection[0] === selectionStart && selection[1] === selectionEnd) return;
    selection = [selectionStart, selectionEnd];
    ctx.changed?.("selection");
  }
  editor.addEventListener("selectionchange", trackSelection);
  editor.addEventListener("select", trackSelection);
  const send = action("studioDSend", {
    id: "json-send",
    run: async () => {
      if (ctx.signal?.aborted || input.pendingFile || send.disabled) return;
      trackSelection();
      const [start, end] = selection;
      const selected = start !== end;
      const original = editor.value;
      const source = selected ? original.slice(start, end) : original;
      const [id, slot] = routes[Number(target.value)];
      const revision = input.interactionRevision;
      send.disabled = true;
      let failure = "studioDRootInvalid";
      try {
        // 不套用展开字符串、排序或折叠等显示选项。先检查原稿，再检查实际选择。
        const read = (value) =>
          ctx.implementation.run({
            input: value,
            options: { operation: "compact", indent: "2", sortOrder: "original" },
          });
        const documentResult = read(original);
        if (documentResult.metadata.duplicateKeys) {
          ctx.status(t("studioDDuplicate"), { error: true });
          return;
        }
        failure = "studioDInvalid";
        if (selected && !isValueRange(original, start, end)) {
          ctx.status(t(failure), { error: true });
          return;
        }
        const result = selected ? read(source) : documentResult;
        let text = source;
        if (result.metadata.normalizedInput) {
          // 保留所选值外层的空白，内部注释和宽松语法由原工具规范化。
          let left = 0, right = source.length;
          while (left < right && " \t\r\n".includes(source[left])) left++;
          while (right > left && " \t\r\n".includes(source[right - 1])) right--;
          text = source.slice(0, left) + result.output + source.slice(right);
        }
        if (documentResult.metadata.normalizedInput) {
          failure = "studioDConversion";
          formatter.parseJsonDocument(text);
          const confirmed = await choose({
            title: t("studioDPreview"),
            signal: ctx.signal,
            content(detail) {
              const preview = node("pre", "studio-preview", text);
              preview.tabIndex = 0;
              detail.append(preview);
            },
            options: [{ value: "send", text: t("studioDConfirm"), primary: true }],
          });
          if (!confirmed || ctx.signal?.aborted) return;
          if (
            input.pendingFile || revision !== input.interactionRevision ||
            editor.selectionStart !== start || editor.selectionEnd !== end ||
            editor.value !== original
          ) {
            ctx.status(t("studioDChanged"), { error: true });
            return;
          }
        }
        const slice = { kind: "json", text };
        if (selected) slice.range = [start, end];
        failure = "studioDSendFailed";
        await ctx.handoff(id, slice, { slot });
      } catch (error) {
        const limited = error.exceededBudget || error.name === "FormatterBudgetError";
        ctx.status(t(limited ? "toolJsonBudget" : failure), { error: true });
      } finally {
        send.disabled = false;
      }
    },
  });
  const headerActions = (ctx.root ?? document).querySelector(".workbench-header-actions");
  if (headerActions) {
    headerActions.prepend(target, send, divider());
  } else {
    ctx.toolbar.append(divider(), target, send);
  }
}

export function mountJson(ctx) {
  const { descriptor } = ctx;
  const control = (key) => descriptor.controls.find((item) => item.key === key);
  const choices = (key) => control(key).options.map(([id, label]) => [id, t(label)]);
  const mode = segments(
    "json-mode",
    t("toolMode"),
    choices("operation").filter(([id]) => id === "format" || id === "compact"),
    control("operation").defaultValue,
    () => refresh(),
  );
  const indent = selectControl(
    t("toolIndent"),
    choices("indent"),
    control("indent").defaultValue,
    "json-indent",
  );
  const sort = selectControl(
    t("toolJsonKeySort"),
    choices("sortOrder"),
    control("sortOrder").defaultValue,
    "json-sort",
  );
  const expand = action("toolJsonExpandEscaped", {
    id: "json-expand-escaped",
    run: () => {
      expand.setAttribute("aria-pressed", String(expand.getAttribute("aria-pressed") !== "true"));
      refresh();
    },
  });
  expand.setAttribute("aria-pressed", "false");
  const wrap = action("toolReadingJsonWrap", {
    id: "json-wrap",
    run: () => {
      const enabled = wrap.getAttribute("aria-pressed") !== "true";
      wrap.setAttribute("aria-pressed", String(enabled));
      input.input.wrap = enabled ? "soft" : "off";
      input.element.classList.toggle("json-wrap", enabled);
      // 只切换阅读方式，不派发输入事件或打断文件交接。关闭后同步高亮层滚动位置。
      if (!enabled) input.redraw();
    },
  });
  wrap.setAttribute("aria-controls", "tool-input");
  wrap.setAttribute("aria-pressed", "false");
  const repair = action("toolRepair", {
    id: "json-repair",
    run: () => {
      const candidate = formatter.repairMojibake(input.input.value);
      if (!candidate.changed) {
        ctx.toast(t("toolJsonRepairNone"));
        return;
      }
      if (
        globalThis.confirm(
          `${t("toolRepairConfirm")}\n\n${candidate.previewBefore}\n→\n${candidate.previewAfter}`,
        )
      ) {
        input.set(candidate.value);
        refresh();
      }
    },
  });
  ctx.toolbar.append(
    group(t("toolMode"), mode.element),
    divider(),
    group(t("toolIndent"), indent),
    group(t("toolJsonKeySort"), sort),
    divider(),
    expand,
    wrap,
    repair,
    node("span", "workbench-toolbar-note", t("toolJsonLiveCheck")),
  );
  const input = inputPane(ctx, {
    title: t("toolJsonInput"),
    subtitle: t("toolJsonLiveCheckShort"),
    placeholder: "toolJsonInputHint",
    highlight: highlightJson,
    accept: ".json,.txt,text/plain,application/json",
  });

  addJsonHandoff(ctx, input);
  const outputActions = resultActions(ctx, {
    download: () => ({
      name: `browser-toolbox-${Date.now()}.json`,
      mime: "application/json;charset=utf-8",
    }),
  });
  const view = segments(
    "json-view",
    t("toolWorkbenchView"),
    [["tree", t("toolJsonTree")], ["source", t("toolJsonSource")]],
    "tree",
    showView,
  );
  const fold = action("toolCollapseAll", { id: "json-fold-all", glyph: "compress" });
  const separator = divider();
  const result = panel(t("toolJsonOutput"), {
    id: "tool-result-workspace",
    result: true,
    actions: [view.element, separator, fold, ...outputActions.buttons],
  });
  const tree = createJsonTree(ctx, result.heading.id, fold);
  const raw = codeResult(result.heading.id);
  result.element.append(tree.style, tree.controls, tree.element, raw.element);
  mountPanes(ctx, input, result);

  let lastResult;
  let inputMetrics = { characters: 0, bytes: 0 };
  const options = () => ({
    operation: mode.value,
    sortOrder: sort.value,
    indent: indent.value,
    expandEscaped: expand.getAttribute("aria-pressed") === "true",
  });
  function showView() {
    const showTree = view.value === "tree";
    fold.hidden = separator.hidden = !showTree;
    raw.element.hidden = showTree;
    tree.show(showTree);
    updateSubtitle();
  }
  function updateSubtitle() {
    result.detail.textContent = lastResult && view.value === "tree"
      ? `${t("toolJsonTreeLabel")} · ${nodeCountLabel(lastResult.root)}`
      : "";
  }
  function updateSummary() {
    if (!inputMetrics || ctx.signal?.aborted) return;
    const before = input.input.value.slice(0, input.input.selectionStart).split("\n");
    const metadata = lastResult?.metadata;
    ctx.stats(
      t("toolJsonCursor", { line: before.length, column: before.at(-1).length + 1 }),
      t("toolJsonCharacterCount", { count: inputMetrics.characters }),
      `${inputMetrics.bytes} B`,
      metadata && `${
        t(
          {
            array: "toolJsonArray",
            object: "toolJsonObject",
            string: "toolJsonStringType",
            number: "toolJsonNumberType",
            literal: lastResult.root.raw === "null" ? "toolJsonNullType" : "toolJsonBooleanType",
          }[metadata.rootType],
        )
      } · ${t("toolJsonDepth")} ${metadata.maxDepth + 1}`,
    );
  }
  // liveResult 串行处理请求，每次重新校验当前值，只复用本轮的数字，不缓存原文。
  let checkedBytes = 0;
  function measureInput() {
    const value = input.input.value;
    let characters = 0;
    for (const _ of value) characters++;
    return { characters, bytes: checkedBytes };
  }
  function apply(next) {
    if (ctx.signal?.aborted) return;
    lastResult = next;
    // 成功时解析器已统计原始输入，空白和错误输入才需额外计数。
    inputMetrics = next?.metadata ?? measureInput();
    outputActions.set(next?.output ?? "");
    raw.set(next?.output ?? "", highlightJson);
    tree.set(next?.root, {
      sortOrder: sort.value,
      indent: indent.value === "tab" ? "\t" : " ".repeat(Number(indent.value)),
      compact: mode.value === "compact",
    });
    updateSubtitle();
    updateSummary();
    const duplicates = next?.metadata.duplicateKeys;
    ctx.status(
      next
        ? t(
          next.metadata.normalizedInput
            ? (duplicates ? "toolJsonConvertedDuplicates" : "toolJsonConverted")
            : (duplicates ? "toolJsonValidDuplicates" : "toolJsonValid"),
          { count: duplicates },
        )
        : "",
      { ok: Boolean(next) },
    );
  }
  const refresh = liveResult(
    () => {
      if (ctx.signal?.aborted) return null;
      const value = input.input.value;
      const runtime = globalThis.BrowserToolboxToolRuntime;
      checkedBytes = value.length ? runtime.byteLength(value) : 0;
      // 与工作台 assertSize 保持相同的双重上限，超限时仍显示实际大小。
      if (checkedBytes > Math.min(descriptor.maxInputBytes, runtime.MAX_RENDER_BYTES)) {
        throw Object.assign(new Error(), { messageKey: "toolWorkbenchInputLimit" });
      }
      if (!/\S/.test(value)) return null;
      return ctx.implementation.run({ input: value, options: options() });
    },
    apply,
    (error) => {
      if (ctx.signal?.aborted) return;
      apply(null);
      const label = error.messageKey ||
        (error.exceededBudget || error.name === "FormatterBudgetError"
          ? "toolJsonBudget"
          : error.line
          ? "toolJsonErrorPosition"
          : "toolInvalid");
      ctx.status(t(label, error), { error: true });
    },
    () => {
      if (ctx.signal?.aborted) return;
      // 失败时没有旧结果，重新输入也要立即清掉上一轮的错误提示。
      ctx.status("");
      if (lastResult) {
        lastResult = null;
        outputActions.set("");
        tree.set(null);
        raw.set("");
        updateSubtitle();
      }
    },
  );

  // 卸载时用无延时请求撤销待执行和在途结果，已中止的请求不会读取输入或更新界面。
  ctx.signal?.addEventListener("abort", () => refresh(), { once: true });
  input.input.addEventListener("input", () => {
    if (ctx.signal?.aborted) return;
    const value = input.input.value;
    const empty = !/\S/.test(value);
    repair.disabled = empty;
    tree.resetInput(empty);
    // 与解析共享一次防抖，选区变化也不能提前扫描尚未稳定的输入。
    if (!value.length) {
      inputMetrics = { characters: 0, bytes: 0 };
      updateSummary();
    } else if (inputMetrics) {
      inputMetrics = null;
      ctx.stats();
    }
    refresh(150);
  });
  input.input.addEventListener("selectionchange", updateSummary);
  for (const control of [indent, sort]) control.addEventListener("change", () => refresh());
  restoreButton(() => {
    input.set(JSON.stringify(
      {
        app: t("browserToolbox"),
        version: chrome.runtime.getManifest().version,
        localOnly: true,
        maxBytes: descriptor.maxInputBytes,
        tools: [t(descriptor.titleKey), t("toolCodecTransform")],
      },
      null,
      2,
    ));
  });
  repair.disabled = true;
  showView();
  return { input, refresh };
}
