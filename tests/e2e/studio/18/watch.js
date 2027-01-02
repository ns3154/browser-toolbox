// SPDX-License-Identifier: GPL-3.0-or-later
// 只观察合成页、扩展激活和辅助功能树，不读取网页正文或替代原页授权。
export async function watchCapture(ctx, source) {
  const { page } = ctx;
  const ax = await source.createCDPSession();
  for (const [p, name] of [[source, "来源"], [page, "工具"]]) {
    p.on("pageerror", (e) => console.log(name, "页面异常", e.name));
    p.on("console", (e) => {
      if (e.text().startsWith("18诊断 ")) console.log(name, e.text());
    });
    const install = () => {
      const report = (event) =>
        console.log(
          "18诊断 " + JSON.stringify({
            event,
            at: Date.now(),
            hidden: document.hidden,
            focus: document.hasFocus(),
            active: document.activeElement?.tagName,
            version: document.querySelector(".s18-stage")?.dataset.version,
            notice: document.querySelector(".s18-notice:not([hidden])")?.innerText,
            status: document.querySelector("#tool-status")?.innerText,
          }),
        );
      for (const name of ["focus", "blur", "visibilitychange", "pageshow", "pagehide"]) {
        globalThis.addEventListener(name, () => report(name));
      }
      let last = "";
      new MutationObserver(() => {
        const state = Array.from(
          document.querySelectorAll(".s18-stage,.s18-notice,#tool-status"),
          (e) => [e.dataset.version, e.hidden, e.dataset.state, e.className],
        );
        if (JSON.stringify(state) !== last) {
          last = JSON.stringify(state);
          report("变化");
        }
      }).observe(document, { subtree: true, attributes: true, childList: true });
    };
    if (p === source) await p.evaluateOnNewDocument(install);
    else await p.evaluate(install);
  }
  console.log(
    "18截图权限",
    await page.evaluate(async () => ({
      all: await chrome.permissions.contains({ origins: ["<all_urls>"] }),
      api: typeof chrome.tabs.captureVisibleTab,
    })),
  );
  return async (step) => {
    const { nodes } = await ax.send("Accessibility.getFullAXTree");
    const buttons = nodes.filter((n) => n.role.value === "button").map((n) => ({
      name: n.name.value,
      focus: !!n.properties.find((p) => p.name === "focused")?.value.value,
    }));
    console.log(
      "18焦点",
      JSON.stringify({
        step,
        buttons,
        active: await page.evaluate(async () =>
          (await chrome.tabs.query({ active: true, currentWindow: true })).map((t) =>
            t.url?.startsWith("chrome-extension:") ? "工具" : "来源"
          )
        ),
      }),
    );
    return buttons.find((b) => b.focus)?.name;
  };
}
