import * as shoulda from "../vendor/shoulda.js";

const testDirectory = new URL("../unit_tests/browser_toolbox/", import.meta.url);
const testFiles = [];
// 递归收集子目录中的单元测试，确保按域分组后不会漏跑用例。
async function collect(directory, prefix = "") {
  for await (const entry of Deno.readDir(directory)) {
    const relative = prefix + entry.name;
    if (entry.isDirectory) {
      await collect(new URL(`${entry.name}/`, directory), `${relative}/`);
    } else if (entry.isFile && entry.name.endsWith("_test.js")) {
      testFiles.push(relative);
    }
  }
}
await collect(testDirectory);

for (const fileName of testFiles.sort()) {
  await import(new URL(fileName, testDirectory).href);
}

Deno.test("BrowserToolbox shoulda 单元测试适配入口", async () => {
  const passed = await shoulda.run();
  if (!passed) {
    const stats = shoulda.getStats();
    throw new Error(`BrowserToolbox 单元测试失败：${stats.failed}/${stats.run}`);
  }
});
