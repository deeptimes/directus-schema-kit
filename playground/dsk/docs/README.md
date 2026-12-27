# DSK 项目文档

DSK 3.2.1 要求 Node.js 26+ 和 Directus `>=12.8.0 <13` 正式版。请先阅读[工作区使用原则](../README.md#使用原则)和[清理前须知](./ai-guide.md#清理前须知)。`dsk init` 只复制缺失文件，升级后请对照安装包审阅已有说明。

## 项目内入口

- [AI 指南](./ai-guide.md)：项目 / Codex / AI 的常用命令、Schema 规则、安全边界和 Directus 约束。

## 安装包内的完整参考

以下文档随 `@deeptimes/directus-schema-kit` 安装，始终以当前安装版本为准：

- [用户与 AI 文档索引](../../node_modules/@deeptimes/directus-schema-kit/docs/user/README.md)
- [Schema DSL](../../node_modules/@deeptimes/directus-schema-kit/docs/user/schema-dsl.md)
- [CLI 参考](../../node_modules/@deeptimes/directus-schema-kit/docs/user/cli-reference.md)
- [Manifest 格式 V1](../../node_modules/@deeptimes/directus-schema-kit/docs/user/manifest.md)
- [兼容性](../../node_modules/@deeptimes/directus-schema-kit/docs/user/compatibility.md)
- [配合 Directus 开发](../../node_modules/@deeptimes/directus-schema-kit/docs/user/directus-development.md)
- [离线比较 d6s 快照](../../node_modules/@deeptimes/directus-schema-kit/docs/user/offline-comparison.md)
- [开发规则](../../node_modules/@deeptimes/directus-schema-kit/docs/user/development-rules.md)

## AI 阅读顺序

1. 本目录的 `ai-guide.md`
2. 安装包内的 `docs/user/README.md`
3. 按任务阅读 `schema-dsl.md`、`cli-reference.md`、`compatibility.md`

DSK 维护者的 Roadmap、测试计划和实现文档不在业务项目的常规阅读范围内。
