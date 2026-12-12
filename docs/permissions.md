# 权限说明

与 Vimium v2.4.2 相比，浏览器工具箱移除了升级通知权限 `notifications`，为原生右键工具菜单增加了
`contextMenus`。当前权限见 [manifest.json](../manifest.json)。

- `<all_urls>`：在用户允许的网页上运行键盘和鼠标输入模块；网页转 Markdown 也使用现有站点访问权读取用户指定范围，并在用户明确确认 ZIP 附件后请求所选资源。浏览器内置页面及未获访问权的网站仍受平台限制。
- `tabs`：执行用户触发的标签页、窗口和 URL 操作。
- `bookmarks`、`history`、`sessions`：保留 Vimium 的 Vomnibar、历史、书签和恢复标签能力。
- `storage`：保存配置和本地指针资源。设置可通过浏览器原生同步存储在设备之间同步，详见[隐私说明](../PRIVACY.md)。
- `scripting`、`webNavigation`：保留上游内容脚本注入和 URL 状态同步行为；网页转 Markdown 按用户操作注入读取器并复核来源文档。
- `favicon`、`search`：保留上游图标和用户主动搜索行为。
- `contextMenus`：为用户主动配置的工具提供原生右键入口。普通文本工具使用短期一次性令牌；网页转 Markdown 的选区或网页空白处入口仅在用户点击后读取相应范围，通过绑定工作台的内存通道交接，不上传页面内容。

网页转 Markdown 不增加权限。单个 Markdown 保存不请求附件；导出 ZIP 仅在用户核对并确认后，使用已有站点访问权直接请求所选附件，不携带 Cookie、授权头，不额外附加来源页地址，也不跟随重定向。

明确不申请：`management`、`cookies`、`webRequest`、`identity`、`nativeMessaging`、`debugger`、`proxy`、`geolocation`、`unlimitedStorage`、`downloads`
等权限。

任何新增权限必须先在本机 `local-development/architecture-decisions/` 完成
ADR、具体用户功能、最小替代方案和隐私影响评估，并在实施时更新本公开权限说明和权限审计结果。本机 ADR
属于开发过程资料，不进入 GitHub 或发布包。
