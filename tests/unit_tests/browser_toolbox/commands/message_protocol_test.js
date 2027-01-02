import "../../test_helper.js";
import "../../../../lib/browser_toolbox/shared/value_utils.js";
import "../../../../lib/browser_toolbox/protocol/command_invocation.js";
import "../../../../lib/browser_toolbox/protocol/message_protocol.js";

context("Message protocol", () => {
  should("查找栏提交只接受四种有限数据动作，拒绝额外命令和目标覆盖", () => {
    const validate = BrowserToolboxMessageProtocol.validateVomnibarSubmission;
    for (
      const value of [
        { handler: "openUrlInCurrentTab", url: "javascript:void(0)" },
        { handler: "openUrlInNewTab", url: "https://synthetic.invalid/" },
        { handler: "launchSearchQuery", query: "中文目标", openInNewTab: false },
        { handler: "selectSpecificTab", id: 23 },
      ]
    ) {
      assert.isTrue(validate(value));
      assert.isFalse(validate({ ...value, tabId: 999 }));
    }
    for (
      const value of [
        null,
        {},
        { handler: "removeTab" },
        { handler: "selectSpecificTab", id: -1 },
        { handler: "openUrlInNewTab", url: "" },
        { handler: "launchSearchQuery", query: "text", openInNewTab: 1 },
      ]
    ) {
      assert.isFalse(validate(value));
    }
  });
  should("accept only known message types and plain data", () => {
    const message = BrowserToolboxMessageProtocol.create("browserToolbox.gestureUpdate", {
      requestId: "request-1234",
      direction: "R",
    });
    assert.isTrue(BrowserToolboxMessageProtocol.validate(message));
    assert.isFalse(
      BrowserToolboxMessageProtocol.validate({ protocolVersion: 1, type: "unknown", fn: () => {} }),
    );
  });

  should("reject a sender from another extension", () => {
    assert.isFalse(
      BrowserToolboxMessageProtocol.isTrustedSender({ id: "other" }, "browsertoolbox"),
    );
    assert.isTrue(
      BrowserToolboxMessageProtocol.isTrustedSender({ id: "browsertoolbox" }, "browsertoolbox"),
    );
  });

  should("validate sender shapes, errors and responses", () => {
    const protocol = BrowserToolboxMessageProtocol;
    let threw = false;
    try {
      protocol.create("unknown");
    } catch (_) {
      threw = true;
    }
    assert.isTrue(threw);
    assert.isFalse(protocol.validate(null));
    assert.isFalse(protocol.validate({ protocolVersion: 2, type: "browserToolbox.invoke" }));
    assert.isFalse(
      protocol.validate({ protocolVersion: 1, type: "browserToolbox.invoke", bad: new Date() }),
    );
    assert.isFalse(protocol.isTrustedSender(null, "id"));
    assert.isFalse(protocol.isTrustedSender({ id: 1 }, "id"));
    assert.isFalse(protocol.isTrustedSender({ id: "other" }, "id"));
    assert.isFalse(protocol.isTrustedSender({}, "id"));
    assert.isFalse(protocol.isTrustedSender({ id: "id" }, null));
    assert.equal({
      protocolVersion: 1,
      type: "browserToolbox.result",
      requestId: "request-1",
      result: { ok: true },
    }, protocol.response("request-1", { ok: true }));
  });
});
