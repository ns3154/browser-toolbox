// SPDX-License-Identifier: GPL-3.0-or-later
// 通过实际视口、祖先裁切与命中测试核对可读行。末行要能随真实键盘导航到达。
export async function readingViewport(page, shot) {
  const selector = "#markdown-source";
  const measure = () =>
    page.$eval(selector, async (el) => {
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      const box = el.getBoundingClientRect(), style = getComputedStyle(el);
      const line = parseFloat(style.lineHeight);
      const top = box.top + el.clientTop + parseFloat(style.paddingTop);
      const bottom = box.top + el.clientTop + el.clientHeight - parseFloat(style.paddingBottom);
      const x = box.left + el.clientLeft + parseFloat(style.paddingLeft) + 4;
      let start = Math.max(top, 0), limit = Math.min(bottom, innerHeight);
      for (let p = el.parentElement; p; p = p.parentElement) {
        if (getComputedStyle(p).overflowY === "visible") continue;
        const r = p.getBoundingClientRect();
        start = Math.max(start, r.top + p.clientTop);
        limit = Math.min(limit, r.top + p.clientTop + p.clientHeight);
      }
      const visible = [];
      for (let i = 0; i < el.value.split("\n").length; i++) {
        const y = top + i * line - el.scrollTop;
        if (
          y >= start - 1 && y + line <= limit + 1 && document.elementFromPoint(x, y + 1) === el &&
          document.elementFromPoint(x, y + line - 1) === el
        ) visible.push(i + 1);
      }
      return {
        visible,
        line,
        height: box.height,
        client: el.clientHeight,
        scroll: el.scrollHeight,
        top: el.scrollTop,
        end: el.selectionEnd === el.value.length,
      };
    });
  const first = await measure();
  await page.focus(selector);
  const move = async (key) => {
    await page.keyboard.down("Control");
    try {
      await page.keyboard.press(key);
    } finally {
      await page.keyboard.up("Control");
    }
  };
  await move("End");
  const last = await measure();
  console.log("G4 转换页视口", JSON.stringify({ first, last }));
  await shot("bottom", "末行代码围栏可见", "Ctrl+End 到文末，实测 " + JSON.stringify(last));
  await move("Home");
  return { first, last };
}
