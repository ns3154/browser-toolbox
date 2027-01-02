// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { waitForFirstInstall } from "../../e2e/helpers/tab_full_text_test_helpers.js";

const extensionBase = "chrome-extension://synthetic";
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function deferred() {
  let resolve;
  const promise = new Promise((done) => resolve = done);
  return { promise, resolve };
}

class FakeBrowser {
  items = [];
  waiters = new Set();

  targets() {
    return [...this.items];
  }

  async waitForTarget(predicate, { timeout }) {
    const existing = this.items.find(predicate);
    if (existing) return existing;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(onTarget);
        reject(new Error("target timeout"));
      }, timeout);
      const onTarget = (target) => {
        if (!predicate(target)) return;
        clearTimeout(timer);
        this.waiters.delete(onTarget);
        resolve(target);
      };
      this.waiters.add(onTarget);
    });
  }

  add(target) {
    this.items.push(target);
    for (const waiter of this.waiters) waiter(target);
  }

  remove(target) {
    this.items = this.items.filter((item) => item !== target);
  }
}

function target(url, page, type = "page") {
  return { type: () => type, url: () => url, page: async () => page };
}

Deno.test("首次安装等待真实引导页出现、加载、关闭并从目标列表移除", async () => {
  const browser = new FakeBrowser();
  const loaded = deferred();
  const closeStarted = deferred();
  const closed = deferred();
  let options;
  const page = {
    waitForFunction: async (_predicate, received) => {
      options = received;
      await loaded.promise;
    },
    close: async () => {
      closeStarted.resolve();
      await closed.promise;
    },
  };
  const wrongOrigin = target("chrome-extension://other/pages/onboarding.html", {});
  const wrongType = target(`${extensionBase}/pages/onboarding.html`, {}, "service_worker");
  const onboarding = target(`${extensionBase}/pages/onboarding.html`, page);
  let settled = false;
  const waiting = waitForFirstInstall(browser, extensionBase, 2000).then(() => settled = true);
  browser.add(wrongOrigin);
  browser.add(wrongType);
  await tick();
  assert.equal(settled, false);
  browser.add(onboarding);
  await tick();
  assert.equal(settled, false);
  assert.equal(options.polling, 50);
  loaded.resolve();
  await closeStarted.promise;
  assert.equal(settled, false);
  closed.resolve();
  await tick();
  assert.equal(settled, false);
  browser.remove(onboarding);
  await waiting;
  assert.equal(settled, true);
  assert.deepEqual(browser.targets(), [wrongOrigin, wrongType]);
});

Deno.test("首次安装可以识别已经出现的引导页", async () => {
  const browser = new FakeBrowser();
  let onboarding;
  let closed = false;
  const page = {
    waitForFunction: async () => {},
    close: async () => {
      closed = true;
      browser.remove(onboarding);
    },
  };
  onboarding = target(`${extensionBase}/pages/onboarding.html`, page);
  browser.add(onboarding);
  await waitForFirstInstall(browser, extensionBase, 1000);
  assert.equal(closed, true);
});

Deno.test("首次安装引导页缺失、无法加载或无法关闭均明确失败", async () => {
  const missing = new FakeBrowser();
  await assert.rejects(
    waitForFirstInstall(missing, extensionBase, 30),
    (error) =>
      error.message === "首次安装引导页未出现" && error.cause?.message === "target timeout",
  );

  const loadFailure = new Error("synthetic load failure");
  const unloaded = new FakeBrowser();
  unloaded.add(target(`${extensionBase}/pages/onboarding.html`, {
    waitForFunction: async () => {
      throw loadFailure;
    },
    close: async () => assert.fail("未加载完成时不能关闭后继续"),
  }));
  await assert.rejects(
    waitForFirstInstall(unloaded, extensionBase, 1000),
    (error) => error.message === "首次安装引导页未加载完成" && error.cause === loadFailure,
  );

  const closeFailure = new Error("synthetic close failure");
  const unclosed = new FakeBrowser();
  unclosed.add(target(`${extensionBase}/pages/onboarding.html`, {
    waitForFunction: async () => {},
    close: async () => {
      throw closeFailure;
    },
  }));
  await assert.rejects(
    waitForFirstInstall(unclosed, extensionBase, 1000),
    (error) => error === closeFailure,
  );
});
