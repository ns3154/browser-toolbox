// SPDX-License-Identifier: GPL-3.0-or-later
// 接收端只允许新工作台领取一次；草稿已被编辑时由 apply 明确拒绝。
export function connectTabFullTextDraft({ apply, onFailure = () => {}, runtime = chrome.runtime }) {
  const port = runtime.connect({ name: "BrowserToolbox.tabFullTextDraft.v1" });
  let settled = false;
  let disposed = false;
  port.onMessage.addListener((message) => {
    if (disposed || settled) return;
    if (message?.type !== "DRAFT" || typeof message.markdown !== "string") {
      settled = true;
      port.postMessage({ type: "REJECT" });
      onFailure("DRAFT_REJECTED");
      return;
    }
    // 同一事件中复核并应用，避免用户输入落在检查与写入之间。
    let accepted = false;
    try {
      accepted = apply(message.markdown) === true;
    } catch (_) {
      // 写入过程异常时无法证明是否已应用，不得报告为明确拒绝。
      settled = true;
      port.postMessage({ type: "UNKNOWN" });
      onFailure("DRAFT_UNAVAILABLE");
      return;
    }
    settled = true;
    port.postMessage({ type: accepted ? "ACK" : "REJECT" });
    if (!accepted) onFailure("DRAFT_REJECTED");
  });
  port.onDisconnect.addListener(() => {
    if (!disposed && !settled) onFailure("DRAFT_UNAVAILABLE");
    disposed = true;
  });
  port.postMessage({ type: "HELLO", version: 1 });
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      port.disconnect();
    },
  };
}
