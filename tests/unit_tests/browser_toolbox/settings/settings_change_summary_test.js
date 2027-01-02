/**
 * 设置变更摘要的单元测试。
 * 测试输入为新旧设置快照，输出为稳定的差异路径和摘要断言。
 */
import "../../test_helper.js";
import "../../../../pages/settings/settings_change_summary.js";

context("Settings change summary", () => {
  const summary = () => globalThis.BrowserToolboxSettingsChangeSummary;
  const message = (key) => key;

  should("工具箱仅展示固定类别、开关和数量，同数替换也应提示", () => {
    const oldBinding = { id: "private-id", pattern: "private-pattern" };
    const newBinding = { ...oldBinding, pattern: "new-private-pattern" };
    const before = {
      mouse: { enabled: true, bindings: [oldBinding], activationDistancePx: 15 },
      siteRules: [{ pattern: "https://private.example" }],
      "private-deleted": "secret",
    };
    const after = {
      mouse: { enabled: false, bindings: [newBinding], activationDistancePx: 18 },
      siteRules: [],
      "private-added": "secret",
    };
    assert.equal({
      added: ["settingsEOther › settingsEFields: 0 → 1"],
      changed: [
        "mouseGestures › enabled: enabled → disabled",
        "mouseGestures › settingsEBindings: settingsEEntries 1 → settingsEEntries 1",
        "mouseGestures › siteProfileActivationDistance (activationDistancePx): 15 → 18",
        "siteRules: settingsEEntries 1 → settingsEEntries 0",
      ],
      removed: ["settingsEOther › settingsEFields: 1 → 0"],
      truncated: false,
    }, summary().preview(before, after, { message }));
  });

  should("预览从存档比较实际写入，草稿中的保留和覆盖可以同时存在", () => {
    const saved = { mouse: { activationDistancePx: 38, showTrail: true } };
    const draft = { mouse: { activationDistancePx: 61, showTrail: false } };
    const final = { mouse: { activationDistancePx: 61, showTrail: true } };
    assert.equal({ saved: true, replaced: true }, summary().draftEffects(saved, draft, final));
    assert.equal({ saved: true, replaced: false }, summary().draftEffects(saved, draft, draft));
    assert.equal({ saved: false, replaced: true }, summary().draftEffects(saved, draft, saved));
    assert.equal({ saved: false, replaced: false }, summary().draftEffects(saved, saved, final));
    assert.equal(
      ["mouseGestures › siteProfileActivationDistance (activationDistancePx): 38 → 61"],
      summary().preview(saved, final, { message }).changed,
    );
  });

  should("激活距离只允许显示范围内的整数，其他值仅统计变化数量", () => {
    for (const value of [201, -1, 1.5, "private"]) {
      const result = summary().preview(
        { mouse: { activationDistancePx: 18 } },
        { mouse: { activationDistancePx: value } },
        { message },
      );
      assert.equal(
        ["mouseGestures › siteProfileActivationDistance (activationDistancePx) › settingsEFields: 1"],
        result.changed,
      );
    }
  });

  should("键盘按补丁比较，不输出搜索地址、键位内容和未修改项", () => {
    const keyboardBefore = {
      keyMappings: "map x private",
      searchEngines: "",
      exclusionRules: [],
      smoothScroll: true,
      hideHud: false,
    };
    const keyboardPatch = {
      keyMappings: "map a secret\r\n\r\nmap b private",
      searchEngines: "p: https://private.example/?token=secret",
      exclusionRules: [{ pattern: "private", passKeys: "secret" }],
      hideHud: false,
    };
    const result = summary().preview({}, {}, { message, keyboardBefore, keyboardPatch });
    assert.equal({
      added: [],
      changed: [
        "Vimium › keyMappings: settingsELines 1 → settingsELines 2",
        "Vimium › searchEngines: settingsELines 0 → settingsELines 1",
        "Vimium › settingsEExclusions: settingsEEntries 0 → settingsEEntries 1",
      ],
      removed: [],
      truncated: false,
    }, result);
  });

  should("自定义字段名不进入翻译键或报告，保留本地资源标识和截断提示", () => {
    const fields = JSON.parse('{"__proto__":true,"constructor":false,"secret.url":"private"}');
    const result = summary().preview({}, fields, { message });
    assert.equal(["settingsEOther › settingsEFields: 0 → 3"], result.added);
    assert.equal(
      ["localAssets", "3", "…"],
      summary().previewReportFields([...Object.keys(fields), "localAssets", "…"]),
    );
    assert.equal([], summary().previewReportFields([]));
  });

  should("separate added, changed, and removed settings", () => {
    const result = summary().summarize(
      { general: { enabled: true }, obsolete: true },
      { general: { enabled: false }, added: true },
    );
    assert.equal(["added"], result.added);
    assert.equal(["general.enabled"], result.changed);
    assert.equal(["obsolete"], result.removed);
  });

  should("summarize binding arrays by stable ids", () => {
    const result = summary().summarize(
      { mouse: { bindings: [{ id: "old", enabled: true }, { id: "keep", enabled: true }] } },
      { mouse: { bindings: [{ id: "keep", enabled: false }, { id: "new", enabled: true }] } },
    );
    assert.equal(["mouse.bindings[new]"], result.added);
    assert.equal(["mouse.bindings[keep].enabled"], result.changed);
    assert.equal(["mouse.bindings[old]"], result.removed);
  });

  should("treat arrays without stable ids as one changed setting", () => {
    const result = summary().summarize(
      { exclusionRules: [{ pattern: "a" }] },
      { exclusionRules: [{ pattern: "b" }] },
    );
    assert.equal(["exclusionRules"], result.changed);
  });

  should("format the first path segment with a localized label", () => {
    assert.equal(
      "Mouse Gestures › activationDistancePx",
      summary().formatPath("mouse.activationDistancePx", { mouse: "Mouse Gestures" }),
    );
  });
});
