# 权限说明

与 Vimium v2.4.2 相比，浏览器工具箱移除了升级通知权限 `notifications`，为原生右键工具菜单增加了
`contextMenus`。当前权限见 [manifest.json](../manifest.json)。

- `<all_urls>` 让键盘和鼠标模块在用户允许的网页上运行。网页转 Markdown
  沿用站点访问权读取指定范围，预览原网页图片时可能请求公开图片，并在用户确认 ZIP
  附件后请求所选资源。浏览器内置页面及未获授权的网站仍受平台限制。
- `tabs` 用于执行用户触发的标签页、窗口和 URL 操作。
- `bookmarks`、`history`、`sessions` 支持 Vomnibar 搜索历史和书签，以及恢复最近关闭的标签页。
- `storage` 保存配置、指针资源和会话数据。Markdown
  模板只在本机保存。[存储与同步范围](../PRIVACY.md#本地存储)
- `scripting`、`webNavigation` 用于注入内容脚本和同步 URL 状态。网页转 Markdown
  按用户操作注入读取器并复核来源文档。
- `favicon`、`search` 分别用于显示网站图标和执行用户主动发起的搜索。
- `contextMenus` 提供原生右键菜单。普通文本工具通过一次性令牌接收选区。网页转 Markdown
  仅在用户点击后读取选区或已加载的网页内容，通过内存交给工作台。

网页转 Markdown 没有增加权限。[附件请求与导出规则](../PRIVACY.md#网页转-markdown-的附件)说明单文件与
ZIP 的区别、主机能看到的信息和请求限制。

扩展不申请
`management`、`cookies`、`webRequest`、`identity`、`nativeMessaging`、`debugger`、`proxy`、`geolocation`、`unlimitedStorage`、`downloads`
等权限。

新增权限前须在本机记录架构决策（ADR），评估具体用途、最小替代方案与隐私影响。实施时同步更新本说明和权限审计。
