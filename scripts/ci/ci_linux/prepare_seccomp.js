// SPDX-License-Identifier: GPL-3.0-or-later
// 只接受从 https://api.github.com/repos/moby/profiles/git/blobs/9c0fcd1c2ab524e1044af172b003b8b5563388f5
// 取得的原始文件。离线运行，输入和输出都在本机开发资料目录，输出不得已存在。
// deno run --no-config --deny-net --allow-read --allow-write scripts/ci/ci_linux/prepare_seccomp.js 输入.json 输出.json
const sourceDigest = "3320527d4568265ac97a077609b1bfd4cfd0d789eeb9239b7e094b1526675406";
export const browserDigest = "e5c80ffdad7113c4fcf21a38bd14ea3b56cbe873ae3a349c2c62771641a81bff";

async function digest(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (n) => n.toString(16).padStart(2, "0")).join("");
}

export async function prepareSeccomp(bytes) {
  if (await digest(bytes) !== sourceDigest) throw new Error("Moby 策略文件的 SHA-256 不符");
  const profile = JSON.parse(new TextDecoder().decode(bytes));
  // 保留默认拒绝及其他规则。Chrome 还要在自己的用户命名空间内调用 chroot 建立沙箱，
  // 容器仍丢弃全部能力，不能向外层进程授予 CAP_SYS_CHROOT。
  profile.syscalls.unshift({
    names: ["clone", "setns", "unshare", "chroot"],
    action: "SCMP_ACT_ALLOW",
  });
  const output = new TextEncoder().encode(JSON.stringify(profile) + "\n");
  if (await digest(output) !== browserDigest) throw new Error("生成的浏览器策略摘要不符");
  return output;
}

if (import.meta.main) {
  if (Deno.args.length !== 2) throw new Error("需要 Moby 原始策略文件和新的输出路径");
  const [input, output] = Deno.args;
  const data = await prepareSeccomp(await Deno.readFile(input));
  await Deno.writeFile(output, data, { createNew: true, mode: 0o600 });
  console.log(`浏览器策略已生成，SHA-256 ${browserDigest}`);
}
