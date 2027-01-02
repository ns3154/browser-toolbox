// SPDX-License-Identifier: GPL-3.0-or-later
import "../../test_helper.js";
import "../../../../lib/browser_toolbox/shared/value_utils.js";
import "../../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../../lib/browser_toolbox/tools/tool_registry.js";
import "../../../../lib/browser_toolbox/tools/tool_icons.js";
import "../../../../lib/browser_toolbox/runtime/module_registry.js";
import "../../../../lib/browser_toolbox/settings/settings_schema.js";
import "../../../../lib/browser_toolbox/shared/popup_blocks.js";
import "../../../../pages/settings/settings_draft.js";
import "../../../../pages/popup/popup_renderer.js";
import "../../../../pages/popup/popup_layout_builder.js";
import { JSDOM } from "jsdom";
import assert from "node:assert/strict";

const { PopupLayoutBuilder } = BrowserToolboxPopupLayoutBuilder;
const { SettingsDraft } = BrowserToolboxSettingsDraft;
const blocks = BrowserToolboxPopupBlocks;
const schema = BrowserToolboxSettingsSchema;
const json = "tool:json.format";
const codec = "tool:codec.transform";
const config = "tool:config.convert";
const tooLong = "😀".repeat(25);
const message = (key) =>
  ({
    popupLabelTooLongError: "最多 {max} 个字符",
    popupLabelComposingError: "请先完成选字",
    popupShortCodec: "编解码",
    popupPendingSaveTitle: "即将保存",
    popupOnlyLayoutChanged: "仅弹窗布局有改动",
    popupSizeL: "大",
    popupSizeM: "中",
    popupAlignLeft: "左对齐",
    popupActualColsPreferred: "实际 {actual}/6 格，按首选宽度显示",
    popupActualColsExpanded: "实际 {actual}/6 格，行尾自动补齐",
    unsavedChanges: "有未保存的修改。",
  })[key] || key;

function fixture(mode = "simple", initial = schema.DEFAULT_SETTINGS) {
  const { window } = new JSDOM("<main></main><button>其他设置</button>");
  const doc = window.document;
  const host = doc.querySelector("main");
  const draft = new SettingsDraft(initial);
  const settings = () => draft.getMutable();
  const builder = new PopupLayoutBuilder({
    container: host,
    documentRef: doc,
    message,
    getSettings: settings,
    onDirty: () => draft.markDirty(),
  });
  builder.loadFromSettings(settings());
  builder.setViewMode(mode);
  const find = (selector) => host.querySelector(selector);
  const row = (id) => find(`[data-editor-row="${id}"]`);
  const field = (id) => find(`input[data-label-block-id="${id}"]`);
  const preview = (id) => find(`.bt-popup-cell button[data-block-id="${id}"]`);
  const click = (node) => {
    assert.ok(node && host.contains(node) && !node.disabled, "按钮必须存在且可用");
    node.focus();
    node.click();
  };
  const action = (key) => click(find(`[data-builder-action="${key}"]`));
  const preset = (id) => click(find(`[data-preset="${id}"]`));
  const type = (input, value, isComposing = false) => {
    input.focus();
    input.value = value;
    input.dispatchEvent(new window.InputEvent("input", { bubbles: true, isComposing }));
  };
  const compose = (input, name) => {
    input.dispatchEvent(new window.CompositionEvent(name, { bubbles: true }));
  };
  const assertSelected = (id) => {
    assert.equal(builder.selectedBlockId, id);
    assert.deepEqual(
      [...host.querySelectorAll("[data-editor-row].is-selected")].map((n) => n.dataset.editorRow),
      [id],
    );
    assert.deepEqual(
      [...host.querySelectorAll(".bt-popup-cell.is-selected")].map((n) => n.dataset.blockId),
      [id],
    );
    assert.equal(preview(id).getAttribute("aria-pressed"), "true");
    assert.equal(preview(id).closest("[hidden]"), null);
  };
  // 只模拟保存边界。真实编辑器、草稿、布局引擎和预览均在独立文档中运行。
  const writes = [];
  const save = () => {
    const check = builder.validateBeforeSave();
    if (!check.ok) {
      builder.render();
      builder.focusErrorField(check.blockId);
    } else {
      builder.applyToSettings(settings());
      writes.push(draft.snapshot());
      builder.loadFromSettings(draft.markSaved());
    }
    return check;
  };
  return {
    doc,
    host,
    builder,
    draft,
    settings,
    find,
    row,
    field,
    preview,
    click,
    action,
    preset,
    type,
    compose,
    assertSelected,
    writes,
    save,
  };
}

context("弹窗积木编辑器", () => {
  for (const mode of ["simple", "table"]) {
    should(`${mode} 删除非法名后可以保存，撤销还原原文，同次加回只取有效属性`, () => {
      const f = fixture(mode);
      f.type(f.field(codec), "😀".repeat(24));
      f.type(f.field(codec), tooLong);
      assert.equal(f.save().message, "最多 24 个字符");
      assert.equal(f.writes.length, 0);
      const input = f.field(codec);
      assert.equal(input.hasAttribute("maxlength"), false);
      assert.equal(input.value, tooLong);
      assert.equal(input.getAttribute("aria-invalid"), "true");
      assert.equal(
        f.doc.getElementById(input.getAttribute("aria-describedby")).textContent,
        "最多 24 个字符",
      );
      f.click(f.row(codec).querySelector(".is-danger"));
      assert.deepEqual(f.builder.validateBeforeSave(), { ok: true });
      assert.equal(f.builder.pendingInvalidInputs.size, 0);
      assert.ok(f.row("tool:time.convert").contains(f.doc.activeElement));
      f.action("undo");
      assert.equal(f.save().blockId, codec);
      assert.equal(f.doc.activeElement.value, tooLong);
      f.click(f.row(codec).querySelector(".is-danger"));
      const add = [...f.host.querySelectorAll(".bt-builder-chip-add")].find((node) =>
        node.textContent === message(blocks.getBlock(codec).titleKey)
      );
      f.click(add);
      assert.equal(f.field(codec).value, "😀".repeat(24));
      assert.equal(f.builder.removedCache.has(codec), false);
      assert.equal(f.save().ok, true);
      assert.equal(f.writes.length, 1);
      assert.equal(f.writes[0].tools.popup.overrides[codec].label, "😀".repeat(24));
      assert.equal(f.field(codec).value, "😀".repeat(24));
    });

    should(`${mode} 组合中拒存、重绘保留原节点和选区，组合结束后保存最终值`, () => {
      const f = fixture(mode);
      const input = f.field(codec);
      f.type(input, "旧值");
      f.compose(input, "compositionstart");
      f.type(input, "正在选择", true);
      input.setSelectionRange(1, 3, "backward");
      f.builder.applyWidthTier(799);
      f.builder.render();
      assert.deepEqual(f.save(), {
        ok: false,
        reason: "composing",
        blockId: codec,
        message: "请先完成选字",
      });
      assert.equal(f.writes.length, 0);
      assert.ok(f.doc.activeElement === input && f.field(codec) === input);
      assert.equal(input.value, "正在选择");
      assert.equal(input.selectionStart, 1);
      assert.equal(input.selectionEnd, 3);
      assert.equal(input.selectionDirection, "backward");
      assert.equal(
        f.doc.getElementById(input.getAttribute("aria-describedby")).textContent,
        "请先完成选字",
      );
      input.value = "选字完成";
      f.compose(input, "compositionend");
      assert.equal(f.builder.composingInputId, null);
      assert.equal(f.field(codec).value, "选字完成");
      assert.equal(f.field(codec).hasAttribute("aria-invalid"), false);
      assert.equal(f.save().ok, true);
      assert.equal(f.writes.length, 1);
      assert.equal(f.writes[0].tools.popup.overrides[codec].label, "选字完成");
    });
  }

  should("切极简、恢复默认和上次保存均替换整份布局，撤销恢复对应错误和缓存", () => {
    const f = fixture("table");
    f.settings().mouse.enabled = false;
    f.type(f.field(codec), "缓存名称");
    f.click(f.row(codec).querySelector(".is-danger"));
    f.type(f.field(json), "格式化");
    f.type(f.field(json), tooLong);
    for (
      const reset of [
        () => f.preset("minimal"),
        () => f.action("restoreDefault"),
        () => f.action("restoreSaved"),
      ]
    ) {
      reset();
      assert.equal(f.builder.validateBeforeSave().ok, true);
      assert.equal(f.builder.removedCache.size, 0);
      assert.equal(f.builder.fieldErrors.size, 0);
      assert.equal(f.builder.pendingInvalidInputs.size, 0);
      assert.equal(f.settings().mouse.enabled, false);
      f.action("undo");
      assert.equal(f.field(json).value, tooLong);
      assert.equal(f.builder.validateBeforeSave().blockId, json);
      assert.equal(f.builder.removedCache.get(codec).label, "缓存名称");
    }
    f.preset("minimal");
    assert.equal(f.save().ok, true);
    assert.deepEqual(f.writes[0].tools.popup, { preset: "minimal" });
    assert.deepEqual(f.writes[0].tools.pinnedIds, []);
    f.builder.addItem(codec);
    assert.equal(f.field(codec).value, "");
  });

  should("只重置当前名称，保留其他错误，移动、切区、切模式、撤销仍能定位", () => {
    const f = fixture("table");
    f.type(f.field(config), "有\u0007控制符");
    f.type(f.field(codec), tooLong);
    assert.equal(f.save().blockId, codec);
    f.builder.setViewMode("simple");
    f.click(f.find(".bt-builder-inspector-label-row button"));
    assert.equal(f.field(codec).value, "");
    assert.equal(f.save().blockId, config);
    assert.ok(f.doc.activeElement === f.field(config));
    assert.equal(f.field(config).value, "有\u0007控制符");
    f.builder.switchZone(config, "main");
    f.action("undo");
    assert.equal(f.save().blockId, config);
    f.assertSelected(config);
    f.type(f.field(config), "纠正");
    assert.equal(f.save().ok, true);
    assert.equal(f.writes.length, 1);
  });

  should("未收到组合结束就失焦时保留未确认文字，恢复定位后可纠正", () => {
    const f = fixture("table");
    const input = f.field(config);
    f.type(input, "有效");
    f.compose(input, "compositionstart");
    f.type(input, "未确认", true);
    f.doc.querySelector("body > button").focus();
    assert.equal(f.builder.composingInputId, null);
    // 失焦以后全局保存需要走常规错误定位分支，不能继续等待一个已结束的会话。
    assert.equal(f.builder.validateBeforeSave().reason, "invalid-label");
    f.builder.setViewMode("simple");
    f.builder.applyWidthTier(800);
    assert.equal(f.save().blockId, config);
    assert.equal(f.writes.length, 0);
    assert.ok(f.doc.activeElement === f.field(config));
    assert.equal(f.field(config).value, "未确认");
    f.type(f.field(config), "确认");
    assert.equal(f.save().ok, true);
    assert.equal(f.writes[0].tools.popup.overrides[config].label, "确认");
  });

  should("明确换基线结束组合并忽略脱离文档的迟到事件，旧错误缓存不再拦截", () => {
    const f = fixture();
    const old = f.field(codec);
    f.type(old, "上个草稿");
    f.compose(old, "compositionstart");
    f.type(old, "未结束", true);
    const next = schema.clone(schema.DEFAULT_SETTINGS);
    next.tools.popup = { preset: "geekCompact" };
    next.tools.pinnedIds = blocks.resolvePopupLayout(next.tools).derivedPinnedIds;
    f.builder.loadFromSettings(f.draft.markSaved(next));
    assert.equal(f.builder.composingInputId, null);
    f.compose(old, "compositionend");
    f.type(old, "旧输入");
    assert.equal(f.field(codec).value, "编解码");
    assert.equal(f.draft.isDirty, false);
    assert.equal(f.builder.undoStack.length, 0);
    f.builder.pendingInvalidInputs.set("tool:password.generate", tooLong);
    f.builder.fieldErrors.set("tool:password.generate", "已移除");
    assert.equal(f.builder.validateBeforeSave().ok, true);
    assert.equal(f.builder.pendingInvalidInputs.size, 0);
    assert.equal(f.builder.fieldErrors.size, 0);
  });

  should("完整表格的行、焦点、预览和键盘定位同步，改名只更新对应项", () => {
    const f = fixture("table");
    f.preset("geekCompact");
    f.row(codec).querySelector("strong").click();
    f.assertSelected(codec);
    const input = f.field(json);
    input.focus();
    f.assertSelected(json);
    f.type(input, "格式化");
    assert.ok(f.doc.activeElement === input);
    assert.equal(f.preview(json).getAttribute("aria-label"), "格式化");
    assert.deepEqual(f.settings().tools.popup, {
      preset: "geekCompact",
      overrides: { [json]: { label: "格式化" } },
    });
    f.click(f.find("#bt-preview-drawer-toggle"));
    f.click(f.preview("page:tables"));
    f.assertSelected("page:tables");
    assert.ok(f.row("page:tables").contains(f.doc.activeElement));
    f.click(f.find("#bt-preview-drawer-toggle"));
    f.field("page:tables").focus();
    f.assertSelected("page:tables");
    assert.equal(f.find(".bt-builder-preview-actions button").textContent, "popupCollapseDrawer");
    f.builder.setViewMode("simple");
    const row = f.row(codec).querySelector(".bt-builder-simple-row");
    row.focus();
    row.dispatchEvent(new f.doc.defaultView.KeyboardEvent("keydown", { key: " ", bubbles: true }));
    f.assertSelected(codec);
    assert.ok(f.row(codec).contains(f.doc.activeElement));
    assert.equal(f.field(codec).value, "编解码");
    f.type(f.field(codec), "");
    assert.deepEqual(f.settings().tools.popup.overrides[codec], { short: false });
    f.action("undo");
    assert.equal(f.field(codec).value, "编解码");
  });

  should("选中项的改名、宽度、实际格数和对齐共用两行，混合草稿与复合项不误报", () => {
    const f = fixture("table");
    f.settings().mouse.enabled = false;
    f.preset("geekCompact");
    f.type(f.field(json), "格式化");
    const card = () => f.find(".bt-builder-changes-card");
    const detail = () => card().querySelector(".bt-builder-changes-sub")?.textContent;
    assert.deepEqual(f.draft.changedKeys().sort(), ["mouse", "tools"]);
    assert.equal(card().querySelector("strong").textContent, "即将保存");
    assert.ok(card().querySelector(".bt-builder-changes-line").textContent.endsWith(" → 格式化"));
    assert.equal(detail(), "大 · 实际 6/6 格，按首选宽度显示 · 左对齐");
    assert.equal(card().querySelectorAll("p").length, 2);
    assert.ok(!card().textContent.includes("仅弹窗布局有改动"));
    f.click(f.row(json).querySelectorAll(".bt-builder-seg-btn")[1]);
    assert.equal(detail(), "中 · 实际 4/6 格，行尾自动补齐 · 左对齐");
    f.click(f.find("#bt-preview-drawer-toggle"));
    f.click(f.preview("block:modules"));
    assert.ok(card().textContent.includes(message(blocks.getBlock("block:modules").titleKey)));
    assert.equal(detail(), undefined);
    assert.ok(!card().textContent.includes("undefined"));
  });

  should("组字中、切换输入模式及纠正后，摘要和保存校验使用同一状态", () => {
    const f = fixture();
    const card = () => f.find(".bt-builder-changes-card");
    const input = f.field(codec);
    f.type(input, "上个名称");
    f.compose(input, "compositionstart");
    f.type(input, "正在组字", true);
    assert.ok(card().textContent.includes("请先完成选字"));
    assert.ok(!card().textContent.includes("上个名称"));
    assert.ok(!card().textContent.includes("即将保存"));
    f.builder.setViewMode("table");
    assert.equal(f.builder.composingInputId, null);
    assert.equal(f.field(codec).value, "正在组字");
    assert.equal(f.save().ok, false);
    f.compose(input, "compositionend");
    assert.equal(f.save().ok, false);
    assert.ok(card().textContent.includes("请先完成选字"));
    f.type(f.field(codec), "完成");
    assert.ok(card().textContent.includes("即将保存"));
    assert.ok(card().textContent.includes(" → 完成"));
    assert.equal(f.save().ok, true);
    assert.equal(f.writes.length, 1);
    assert.equal(card().hidden, true);
  });

  should("取消组合和恢复原名都清除提示，保存前检查控件实际值", () => {
    const f = fixture();
    const input = f.field(codec);
    input.focus();
    f.compose(input, "compositionstart");
    assert.equal(f.builder.validateBeforeSave().ok, false);
    f.compose(input, "compositionend");
    assert.equal(f.builder.validateBeforeSave().ok, true);
    assert.equal(f.find(".bt-builder-changes-card").hidden, true);
    assert.equal(f.builder.undoStack.length, 0);
    f.type(input, tooLong);
    input.setSelectionRange(2, 8, "backward");
    assert.equal(f.save().ok, false);
    assert.equal(f.field(codec).selectionStart, 2);
    assert.equal(f.field(codec).selectionEnd, 8);
    f.click(f.find(".bt-builder-inspector-label-row button"));
    assert.equal(f.builder.hasUnsavedChanges(), false);
    assert.equal(f.draft.isDirty, false);
    assert.equal(f.builder.validateBeforeSave().ok, true);
    f.field(codec).value = "最新输入";
    assert.equal(f.save().ok, true);
    assert.equal(f.writes[0].tools.popup.overrides[codec].label, "最新输入");
  });

  should("内容盒跨六个边界时保留选区、焦点、抽屉和撤销，折叠预览也可编辑", async () => {
    let notify;
    stub(
      globalThis,
      "ResizeObserver",
      class {
        constructor(callback) {
          notify = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    const f = fixture();
    // clientWidth 包含内边距，不能用它覆盖观察器已经给出的内容净宽。
    Object.defineProperty(f.host, "clientWidth", { get: () => 1150 });
    f.click(f.find("#bt-preview-drawer-toggle"));
    f.click(f.preview(config));
    assert.equal(f.draft.isDirty, false);
    f.type(f.field(config), "保留😀光标");
    f.field(config).setSelectionRange(1, 4, "backward");
    for (
      const [width, tier] of [
        [1100, "wide"],
        [1099, "medium"],
        [960, "medium"],
        [959, "compact"],
        [800, "compact"],
        [799, "narrow"],
        [960, "medium"],
        [1100, "wide"],
      ]
    ) {
      notify([{ target: f.host, contentRect: { width } }]);
      await Promise.resolve();
      assert.equal(f.host.dataset.layoutTier, tier);
      assert.ok(f.find(`.bt-builder-root.is-tier-${tier}`));
      const input = f.field(config);
      assert.ok(input && f.doc.activeElement === input, `${width} 像素时名称框丢失焦点`);
      assert.equal(input.value, "保留😀光标");
      assert.deepEqual([input.selectionStart, input.selectionEnd, input.selectionDirection], [
        1,
        4,
        "backward",
      ]);
      assert.equal(f.builder.undoStack.length, 1);
      assert.equal(f.builder.previewDrawerOpen, true);
      if (width >= 960) f.assertSelected(config);
      if (width < 800) assert.ok(f.row(config).contains(input));
    }
    f.action("undo");
    assert.equal(f.draft.isDirty, false);
    f.builder.destroy();
  });

  should("重绘和提交失败保留草稿，恢复上次保存保留原字段缺省和其他设置", () => {
    const f = fixture("table", { tools: {}, other: "原始" });
    f.settings().other = "其他草稿";
    f.preset("geekCompact");
    f.type(f.field(json), "格式化");
    f.builder.setExternalError({ type: "quota" });
    f.builder.loadFromSettings(f.settings(), { clearHistory: false });
    assert.equal(f.builder.hasUnsavedChanges(), true);
    assert.equal(f.builder.undoStack.length, 2);
    assert.equal(f.field(json).value, "格式化");
    assert.ok(f.find(".bt-builder-diag-card"));
    f.action("restoreSaved");
    assert.deepEqual(f.settings(), { tools: {}, other: "其他草稿" });
    assert.equal(f.builder.hasUnsavedChanges(), false);
    f.action("undo");
    assert.equal(f.field(json).value, "格式化");
    assert.equal(f.save().ok, true);
    f.builder.undo();
    f.builder.undo();
    assert.equal(f.builder.undoStack.length, 0);
    assert.equal(f.draft.isDirty, false);
    assert.equal(f.builder.draftState.preset, "geekCompact");
    assert.equal(f.field(json).value, "格式化");
    assert.deepEqual(f.settings(), f.writes[0]);
  });

  should("保存重开后的正式渲染与编辑预览逐行一致，移除缓存不跨保存", () => {
    const f = fixture("table");
    f.preset("geekCompact");
    f.type(f.field(json), "格式化");
    f.type(f.field(codec), "临时名称");
    f.click(f.row(codec).querySelector(".is-danger"));
    f.click(f.row(json).querySelectorAll(".bt-builder-seg-btn")[1]);
    f.click(f.find("#bt-preview-drawer-toggle"));
    const rows = (root) =>
      [...root.querySelectorAll(".bt-popup-row")].map((row) =>
        [...row.querySelectorAll(".bt-popup-cell")].map((cell) => ({
          zone: cell.closest("[data-zone]").dataset.zone,
          id: cell.dataset.blockId,
          name: cell.querySelector(".bt-popup-block-text")?.textContent,
          cols: cell.dataset.cols,
          align: cell.dataset.align,
        }))
      );
    const before = rows(f.host);
    assert.equal(before.flat().length, 13);
    assert.equal(before[0][0].name, "格式化");
    assert.equal(f.save().ok, true);
    const native = f.doc.createElement("div");
    BrowserToolboxPopupRenderer.renderPopupSurface(native, {
      mode: "native",
      documentRef: f.doc,
      message,
      layoutState: blocks.resolvePopupLayout(f.writes[0].tools),
      drawerOpen: true,
    });
    assert.deepEqual(rows(native), before);
    assert.deepEqual(rows(f.host), before);
    assert.equal(f.builder.removedCache.size, 0);
    f.click(f.find(`[data-library-id="${codec}"]`));
    assert.equal(f.field(codec).value, "");
    f.action("undo");
    assert.equal(f.draft.isDirty, false);
    assert.deepEqual(rows(f.host), before);
  });

  should("连续输入合并一次，失焦另起一步，超过 20 步只撤销最近 20 次", () => {
    const f = fixture();
    for (let i = 1; i <= 21; ++i) {
      f.type(f.field(codec), "编辑中");
      f.type(f.field(codec), `第${i}次`);
      f.field(codec).blur();
    }
    assert.equal(f.builder.undoStack.length, 20);
    for (let i = 20; i >= 1; --i) {
      f.action("undo");
      assert.equal(f.field(codec).value, `第${i}次`);
    }
    assert.equal(f.find('[data-builder-action="undo"]').disabled, true);
    assert.equal(f.builder.hasUnsavedChanges(), true);
  });
});

context("弹窗布局诊断卡", () => {
  function setup(popup, pinnedIds = []) {
    const saved = structuredClone(schema.DEFAULT_SETTINGS);
    Object.assign(saved.tools, { popup, pinnedIds });
    const f = fixture("simple", saved);
    const events = [];
    f.builder.onNavigateSection = (section) => events.push(section);
    f.builder.onReloadFromStorage = () => {
      events.push("reload");
      f.builder.loadFromSettings(f.draft.reset());
    };
    const choose = (key) =>
      f.click(
        [...f.host.querySelectorAll(".bt-builder-diag-actions button")].find((node) =>
          node.textContent === message(key)
        ),
      );
    return { ...f, choose, events, saved };
  }

  for (const choice of ["popupAdoptCurrentLayout", "popupRebuildFromPinned"]) {
    should(`固定项不一致时 ${choice} 只改草稿，撤销还原冲突`, () => {
      const f = setup({ preset: "minimal" }, ["json.format"]);
      assert.ok(f.builder.draftState.mismatchWithPinnedIds);
      assert.deepEqual(f.settings(), f.saved);
      f.choose(choice);
      assert.equal(f.builder.draftState.mismatchWithPinnedIds, false);
      assert.equal(f.draft.isDirty, true);
      assert.equal(
        f.builder.draftState.main.some((item) => item.id === json),
        choice === "popupRebuildFromPinned",
      );
      assert.deepEqual(f.settings().tools.pinnedIds, f.builder.draftState.derivedPinnedIds);
      assert.deepEqual(f.draft.savedSnapshot(), f.saved);
      f.action("undo");
      assert.ok(f.builder.draftState.mismatchWithPinnedIds);
      assert.equal(f.draft.isDirty, false);
      assert.deepEqual(f.settings(), f.saved);
    });
  }

  should("空布局可从积木库添加，撤销恢复原有空布局", () => {
    const f = setup({ preset: "custom", main: [], drawer: [] });
    assert.equal(f.builder.draftState.main.length, 0);
    assert.equal(f.find(".bt-popup-cell"), null);
    f.click(f.find(`[data-library-id="${json}"]`));
    assert.deepEqual(f.settings().tools.pinnedIds, ["json.format"]);
    assert.ok(f.draft.isDirty);
    f.action("undo");
    assert.deepEqual(f.settings(), f.saved);
    assert.equal(f.draft.isDirty, false);
  });

  should("空间不足可定位自定义名和同步设置，冲突明细可展开、收起和明确重载", () => {
    const f = setup({
      preset: "minimal",
      overrides: { "action:commandCenter": { label: "命令" } },
    });
    f.builder.setExternalError({ type: "quota" });
    f.choose("popupCheckDisplayNames");
    assert.equal(f.builder.selectedBlockId, "action:commandCenter");
    f.choose("popupOpenSyncSettings");
    assert.deepEqual(f.events, ["general"]);
    assert.deepEqual(f.settings(), f.saved);
    f.type(f.field("action:commandCenter"), "草稿");
    f.builder.setExternalError({ type: "conflict", paths: ["tools.popup"] });
    f.choose("popupViewChanges");
    const detail = f.find(".bt-builder-diag-pre");
    assert.ok(!detail.hidden && detail.textContent === "tools.popup");
    f.choose("popupViewChanges");
    assert.ok(detail.hidden);
    assert.ok(f.draft.isDirty);
    assert.deepEqual(f.draft.savedSnapshot(), f.saved);
    f.choose("popupReloadSettings");
    assert.deepEqual(f.events, ["general", "reload"]);
    assert.equal(f.builder.externalErrorBanner, null);
    assert.deepEqual(f.settings(), f.saved);
    assert.equal(f.draft.isDirty, false);
  });

  should("缺少固定项与布局的旧配置，修改再撤销保持原字段缺省", () => {
    const initial = structuredClone(schema.DEFAULT_SETTINGS);
    delete initial.tools.popup;
    delete initial.tools.pinnedIds;
    const f = fixture("simple", initial);
    f.builder.updateItemSize("tool:password.generate", "m");
    assert.ok(f.builder.catalogLayout().pending.has("tool:password.generate"));
    f.builder.undo();
    assert.deepEqual(f.settings().tools, initial.tools);
    assert.equal(f.draft.isDirty, false);
  });

  should("移走并加回保留用户短名、尺寸及其他抽屉项顺序", () => {
    const popup = {
      preset: "developer",
      overrides: { "tool:password.generate": { size: "s", label: "密" } },
    };
    const f = setup(popup, blocks.resolvePopupLayout({ popup }).derivedPinnedIds);
    const original = structuredClone(f.builder.draftState.drawer);
    f.builder.removeItem("tool:password.generate");
    assert.deepEqual(
      f.builder.draftState.drawer,
      original.filter((x) => x.id !== "tool:password.generate"),
    );
    f.builder.addItem("tool:password.generate", "drawer", "page:tables");
    assert.deepEqual(f.builder.draftState.drawer, original);
    assert.equal(f.draft.isDirty, false);
  });

  should("02 加入极客主屏第六行或抽屉第五项，移走只恢复原始预设差量", () => {
    for (const zone of ["main", "drawer"]) {
      const popup = { preset: "geekCompact" };
      const origin = blocks.resolvePopupLayout({ popup });
      const f = setup(popup, origin.derivedPinnedIds);
      f.builder.addItem("tool:code.format", zone);
      assert.equal(f.save().ok, true);
      const saved = blocks.resolvePopupLayout(f.writes[0].tools);
      assert.deepEqual(saved[zone].slice(0, -1), origin[zone]);
      assert.equal(saved[zone].at(-1).id, "tool:code.format");
      assert.equal(blocks.layoutRows(saved.main).length, zone === "main" ? 6 : 5);
      assert.equal(saved.drawer.length, zone === "drawer" ? 5 : 4);
      f.builder.removeItem("tool:code.format");
      assert.equal(f.save().ok, true);
      assert.deepEqual(f.writes[1].tools, f.saved.tools);
    }
  });

  should("损坏保护可检查错误字段并进入恢复页，保留原始值", () => {
    const f = setup({ preset: "invalid-for-test" });
    assert.ok(f.builder.draftState.isCorrupt);
    assert.equal(f.builder.validateBeforeSave().ok, false);
    f.choose("popupViewErrorFields");
    const fields = f.find(".bt-builder-diag-pre");
    assert.ok(!fields.hidden && fields.textContent.length > 0);
    f.choose("popupOpenRecovery");
    assert.deepEqual(f.events, ["backupAbout"]);
    assert.deepEqual(f.settings(), f.saved);
    assert.equal(f.draft.isDirty, false);
  });
});
