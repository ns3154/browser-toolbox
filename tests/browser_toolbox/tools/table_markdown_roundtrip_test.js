// SPDX-License-Identifier: GPL-3.0-or-later
import { JSDOM } from "jsdom";
import "../../../pages/tools/table_tool.js";
import { renderEditedMarkdown } from "../../../pages/tools/markdown/editor_preview.js";

function assertEqual(actual, expected, context) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `${context}\n实际：${JSON.stringify(actual)}\n预期：${JSON.stringify(expected)}`,
    );
  }
}

function previewRows(rows, mode, expected = rows, checkPreview = () => {}) {
  const delimiter = mode === "tsvToMarkdown" ? "\t" : ",";
  const source = rows.map((row) =>
    row.map((value) => {
      return /["\r\n]/.test(value) || value.includes(delimiter)
        ? `"${value.replaceAll('"', '""')}"`
        : value;
    }).join(delimiter)
  ).join("\n");
  const { output } = BrowserToolboxTableTool.run(source, { mode });
  const dom = new JSDOM("<div></div>");
  try {
    const root = dom.window.document.querySelector("div");
    const result = renderEditedMarkdown(root, output);
    assertEqual(result.ok, true, `${mode} 预览失败：${output}`);
    assertEqual(root.querySelectorAll("table").length, 1, `${mode} 未生成表格：${output}`);
    const actual = [
      [...root.querySelectorAll("thead th")].map((cell) => cell.textContent),
      ...[...root.querySelectorAll("tbody tr")].map((row) =>
        [...row.querySelectorAll("td")].map((cell) => cell.textContent)
      ),
    ];
    assertEqual(actual, expected, `${mode} 预览表格内容或列数错误：${output}`);
    checkPreview(root);
    return output;
  } finally {
    dom.window.close();
  }
}

Deno.test("CSV 转 Markdown 后，反斜杠加竖线不会导致后续单元格错列", () => {
  const rows = [["A", "B"], ["a\\|b", "KEEP"]];
  const output = previewRows(rows, "csvToMarkdown");
  assertEqual(output, "| A | B |\n| --- | --- |\n| a\\\\\\|b | KEEP |", "生成的 Markdown 转义错误");
});

Deno.test("CSV 和 TSV 的表头与数据行保留竖线及连续反斜杠", () => {
  const rows = [["头\\|一", "普通|表头", "末列"]];
  for (let count = 0; count <= 8; count++) {
    const slashes = "\\".repeat(count);
    rows.push([`前${slashes}|后`, `|${slashes}|尾`, `KEEP${slashes}|`]);
  }
  for (const mode of ["csvToMarkdown", "tsvToMarkdown"]) previewRows(rows, mode);
});

Deno.test("CSV 和 TSV 的普通路径、末尾反斜杠及普通竖线经过预览后保持原值", () => {
  const rows = [
    ["路径", "内容", "保留列"],
    ["C:\\Users\\Alice\\report.txt", "a|b", "KEEP"],
    ["C:\\repo\\.git\\config", "left||right", "KEEP"],
    ["\\\\server\\share\\folder", "|开始和结尾|", "KEEP"],
    ["C:\\", "结束\\\\", "KEEP"],
    ["连续\\\\\\\\反斜杠", "只有\\", "KEEP"],
  ];
  for (const mode of ["csvToMarkdown", "tsvToMarkdown"]) previewRows(rows, mode);
});

Deno.test("表格行内代码中的路径和竖线保持原有显示", () => {
  const rows = [
    ["代码", "混合内容", "保留列"],
    ["`C:\\repo\\.git`", "前\\|后 `a\\|b`", "KEEP"],
    ["``含`反斜杠\\和竖线|``", "`\\\\server\\share`", "KEEP"],
  ];
  const expected = [
    rows[0],
    ["C:\\repo\\.git", "前\\|后 a\\|b", "KEEP"],
    ["含`反斜杠\\和竖线|", "\\\\server\\share", "KEEP"],
  ];
  for (const mode of ["csvToMarkdown", "tsvToMarkdown"]) {
    previewRows(rows, mode, expected, (root) => {
      assertEqual(root.querySelectorAll("tbody code").length, 4, `${mode} 行内代码格式丢失`);
    });
  }
});

Deno.test("表格中原有的反引号转义和行内代码解释保持不变", () => {
  const threeSlashes = "\\".repeat(3);
  const rows = [
    ["内容", "保留列"],
    ["前\\`文字\\`后", "KEEP"],
    ["前\\\\`代码`后", "KEEP"],
    [`前${threeSlashes}\`文字${threeSlashes}\`后`, "KEEP"],
  ];
  const expected = [
    rows[0],
    ["前`文字`后", "KEEP"],
    ["前\\代码后", "KEEP"],
    ["前\\`文字\\`后", "KEEP"],
  ];
  for (const mode of ["csvToMarkdown", "tsvToMarkdown"]) {
    previewRows(rows, mode, expected, (root) => {
      assertEqual(root.querySelectorAll("tbody code").length, 1, `${mode} 反引号解释发生变化`);
    });
  }
});
