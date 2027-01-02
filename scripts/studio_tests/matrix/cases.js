// SPDX-License-Identifier: GPL-3.0-or-later
import { toolId } from "../shared/plan.js";

const locales = ["zh_CN", "zh_TW", "en", "ja", "es"];
const themes = ["sage-mist", "cobalt", "paper-ink", "slate"];
const sizes = ["wide", "narrow", "zoom"];

// 每项跑四主题各两种明暗。每五个工具轮换一次视口，前十五项覆盖公共层的全部 120 种组合。
export function cases(group) {
  if (!/^matrix[1-7]$/.test(group)) throw new Error("未知矩阵组");
  const start = (Number(group.slice(-1)) - 1) * 3;
  const rows = [];
  for (let n = start; n < start + 3; n++) {
    const key = String(n + 1).padStart(2, "0");
    let long = false;
    for (let i = 0; i < 8; i++) {
      const theme = themes[Math.floor(i / 2)];
      const scheme = i % 2 ? "dark" : "light";
      const language = locales[(n + i) % 5];
      const size = sizes[(Math.floor(n / 5) + i) % 3];
      const stress = size === "narrow" && !long;
      if (stress) long = true;
      rows.push({
        key,
        id: toolId(key),
        theme,
        scheme,
        language,
        size,
        stress,
        state: [group, language, theme, scheme, size].join("-"),
      });
    }
  }
  return rows;
}

export const longText = "Pedido_注文番号_訂單詳情_Langtext_".repeat(32) + "END-9876";

// 文本类另用真实输入控件。页面和图片类保留未授权入口，另验其实际本地化提示。
export function fixture(key) {
  const json = JSON.stringify({ orders: [{ id: longText }] });
  const address = "https://example.test/orders?name=" + "shipment-".repeat(112) + "9876";
  return ({
    "01": [".s01-source", "# " + longText],
    "02": [".s02-source", "const order = " + JSON.stringify(longText) + ";"],
    "03": ['[data-s03="A"]', longText],
    "04": [".s04-sample", longText],
    "06": [".s06-A", json],
    "07": [".s07-input", json],
    "08": [".s08-source", json],
    "09": ["#s09-A", "id," + longText + "\n1,42"],
    "10": [".s10-input", address],
    "11": ["#s11-source", "curl '" + address + "'"],
    "12": [".s12-input", "INFO " + longText],
    "13": [".s13-source", "Preparing: SELECT ? AS " + longText],
    "14": [".s14-input", longText],
  })[key];
}

// 在工具自身视图中逐字核对长说明，不使用公共标题或目录文案代替。
export const notices = {
  "05": [".s05-policy", "Policy"],
  "09": ["#s09-pull", "Pull"],
  "15": [".s15-empty", "SelectFirst"],
  "16": [".s16-intro p", "Choose"],
  "17": [".s17-start p", "Intro"],
  "18": [".s18-empty p", "Instructions"],
  "19": [".s19-empty", "Hint"],
  "20": [".s20-stage > span", "Drop"],
  "21": [".s21-card strong", "Drop"],
};
