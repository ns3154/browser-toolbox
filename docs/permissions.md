# 权限说明

与 Vimium v2.4.2 相比，浏览器工具箱移除了升级通知权限 `notifications`，为原生右键工具菜单增加了
`contextMenus`。以下按 [Chrome 与 Edge 清单](../manifest.json)说明。

- `<all_urls>`
  允许键盘、鼠标和网页工具在用户授权的页面运行。浏览器内置页和未获授权的网站仍受平台限制。
- `tabs`
  支持用户触发的标签整理、关闭、重复页核对和工作区恢复。关闭或移窗前先预览操作范围，再逐项检查状态。
- `bookmarks`、`history`、`sessions` 支持 Vomnibar 搜索书签、历史及恢复最近关闭的标签页。
  在标签管理中点「恢复最近关闭项」时，扩展也会用 `sessions`
  请求浏览器恢复最近关闭的一个标签页或窗口。该项可能与本批操作无关，无法整批撤销。
- `storage`
  保存配置、指针资源、会话状态和用户主动暂存的本机工作区。[存储与同步范围](../PRIVACY.md#本地存储)
- `scripting`、`webNavigation` 用于注入内容脚本和同步 URL 状态。网页转 Markdown
  据此按需加载读取器并核对来源文档。提取表格、提取图片和关键词高亮也只在用户点击后加载到当前已授权的顶层网页。
  高亮输入框使用扩展自有的 `pages/highlight_input.html`。HTTP 和 HTTPS 页面可以嵌入它，
  只有通过扩展核验的原文档才能启用输入框。关键词经专用消息端口在本页处理。
- `favicon`、`search` 分别用于显示网站图标和执行用户主动发起的联网搜索。
- `contextMenus` 提供智能划词等原生右键菜单。普通工具用一次性令牌传递选区。网页转 Markdown
  在点击后读取选区或已加载内容，通过内存交给工作台。

[Firefox 构建](../scripts/release/release_artifacts.js)移除 `favicon`，增加 `clipboardRead` 和
`clipboardWrite` 用于剪贴板读写。

跨标签页全文搜索复用 `tabs`、`scripting` 和 `webNavigation`
选取范围、按需读取网页并核对来源。划词浮窗的「搜标签正文」也只在本地查找。[选区、查询和摘录的处理](../PRIVACY.md#在浏览器内处理的数据)

网页转 Markdown 沿用已有站点权限。预览可能自动请求符合条件的公开原图，ZIP
只下载用户确认的附件。[请求限制与接收方](../PRIVACY.md#网页转-markdown-的附件)

Studio 网页阅读、大纲、链接提取与可见区域截图复用既有 `tabs`、`scripting` 和 `webNavigation` 权限，仅在用户主动触发后作用于当前已授权标签页，未新增权限。

扩展不申请
`management`、`cookies`、`webRequest`、`identity`、`nativeMessaging`、`debugger`、`proxy`、`geolocation`、`unlimitedStorage`、`downloads`
等权限。

新增权限前须在本机记录架构决策（ADR），评估具体用途、最小替代方案与隐私影响。实施时同步更新本说明和权限审计。
