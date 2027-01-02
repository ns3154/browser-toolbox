// SPDX-License-Identifier: GPL-3.0-or-later
// 版本只在输入、规则、选区实际变化时推进。切换实例会停止计算，不清除输入。
export function createLifecycle(instanceId, signal, active) {
  let input = 0, options = 0, selection = 0, serial = 0, generation = 0, job = null;
  function revision() {
    return { instanceId, input, options, selection, generation };
  }
  function current(version) {
    return !signal.aborted && active() && version?.instanceId === instanceId &&
      version.generation === generation && version.input === input && version.options === options &&
      version.selection === selection;
  }
  function cancelJob() {
    const old = job;
    job = null;
    old?.abort();
  }
  // 离开再返回不能让旧文件读取或旧计算恢复有效，文稿和选区版本保持不变。
  function suspendJobs() {
    generation++;
    cancelJob();
  }
  function changed(type = "input") {
    if (type === "selection") selection++;
    else if (type === "options") options++;
    else input++;
    cancelJob();
    return type === "selection" ? selection : input + options;
  }
  function startJob() {
    cancelJob();
    const version = revision();
    const controller = job = new AbortController();
    if (!current(version)) cancelJob();
    return {
      id: ++serial,
      signal: controller.signal,
      current: () => job === controller && !controller.signal.aborted && current(version),
      cancel: () => {
        if (job === controller) cancelJob();
      },
    };
  }
  signal.addEventListener("abort", cancelJob, { once: true });
  return { revision, current, changed, startJob, cancelJob, suspendJobs };
}
