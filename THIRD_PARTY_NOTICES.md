# 第三方代码与资源声明

发布前按[构建脚本](scripts/release/release_artifacts.js)、[锁文件](deno.lock)和实际包内容核对第三方来源。

## Vimium v2.4.2

- 来源：<https://github.com/philc/vimium>
- 固定标签：v2.4.2
- 固定提交：eb737abd
- 许可证：MIT
- [MIT 许可证原文](LICENSES/MIT-Vimium.txt)
- 原始版权：Phil Crosby、Ilya Sukhar
- 范围：本仓库从 Vimium 保留或修改的代码、页面、图标和测试资产，继续受其原始 MIT
  许可证和版权声明约束。

## 随包的解析器与数据

- [yaml](vendor/yaml.js) 由 Eemeli Aro 开发，用于 Properties 与 YAML
  本地转换。[ISC 许可](LICENSES/ISC-yaml.txt) · [构建脚本](scripts/release/build_yaml_vendor.js)
- [时区城市名](pages/tools/time_zone_names.js)来自 ICU 78.2，版权归 Unicode, Inc.
  所有。[Unicode-3.0 许可](LICENSES/Unicode-3.0.txt)
- [QR Code generator 1.8.0](vendor/qr/qrcodegen.js) 由 Project Nayuki 开发，用于本地生成二维码。
  在[原始 TypeScript](https://github.com/nayuki/QR-Code-generator/blob/720f62bddb7226106071d4728c292cb1df519ceb/typescript-javascript/qrcodegen.ts)
  中补充模块导出并转译为 JavaScript。[MIT 许可](LICENSES/MIT-qrcodegen.txt)
- [jsQR 1.4.0](vendor/qr/jsqr.js) 由 Cosmo Wolfe 等贡献者开发，用于识别用户选取的图片。
  将[原始模块](https://github.com/cozmo/jsQR/tree/49a9633931fb8030ac2fc9cecc121d6e5a19f9a3)
  转译、打包为本地 ES 模块。[Apache-2.0 许可](LICENSES/Apache-2.0-jsQR.txt)

## shoulda.js

- 来源：<https://github.com/philc/shoulda.js>
- 用途：tests/vendor/shoulda.js 的测试框架
- 许可证：MIT
- [MIT 许可证原文](LICENSES/MIT-shoulda.txt)
- 版权：Phil Crosby，2023
- 该依赖只用于测试，不进入扩展运行时功能。

## 仅开发/测试使用的包

[make.js](make.js) 与 [deno.json](deno.json) 使用 Deno、Drake、Puppeteer、jsdom、json5、deno-dom 和
Deno 标准模块完成开发与测试。

## 项目自有内容

除另有声明外，项目新增的文档、治理文件和代码按 [GPL-3.0-or-later](LICENSE) 发行。未复制 CrxMouse
的代码、图片、图标、文案或设置界面。
