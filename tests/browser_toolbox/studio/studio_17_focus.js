// SPDX-License-Identifier: GPL-3.0-or-later
// 由 17 的真实无头队列调用。确认与断开直接经过原页和扩展端口。
export async function revokeOutline(ctx, source, open) {
  const { page } = ctx;
  for (const change of ["keep", "other", "removed"]) {
    await source.bringToFront();
    await source.click("header input");
    await open();
    if (change === "other") await source.click("header button");
    if (change === "removed") {
      await source.evaluate(() => document.querySelector("header input").remove());
    }
    await page.reload({ waitUntil: "load" });
    await source.waitForSelector("[data-studio-outline]", { hidden: true });
    // 保持原页焦点。后台标签可能暂停动画帧，直接观察重载后的控件挂载与启用。
    await page.waitForFunction(
      () => document.querySelector('[data-tool-ready="true"] [data-s17=open]:enabled') !== null,
      { polling: "mutation" },
    );
    ctx.equal(
      await source.evaluate(() => document.activeElement.tagName),
      ({ keep: "INPUT", other: "BUTTON", removed: "BODY" })[change],
      "真实确认后重载工作台触发端口撤权，原页焦点 " + change,
    );
    ctx.equal(
      await source.evaluate(() => document.body.getAttribute("style")),
      null,
      "撤权原页样式不变 " + change,
    );
    if (change === "removed") {
      await source.evaluate(() => {
        const input = document.createElement("input");
        document.querySelector("header").append(input);
      });
    }
  }
}

export async function retainedOutline(ctx, source) {
  await source.waitForSelector("[data-studio-outline]", { hidden: true });
  ctx.equal(
    await source.evaluate(() => document.activeElement.tagName),
    "INPUT",
    "P retain 清理目录后恢复确认前焦点",
  );
}
