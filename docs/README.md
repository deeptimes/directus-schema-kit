# 开发文档

DSK 3.2.1 要求 Node.js 26+ 和 Directus `>=12.8.0 <13` 正式版。首次接入请先阅读[使用原则](../README.md#使用原则)和[开发环境清理](./user/cli-reference.md#开发环境清理)，再按 [README](../README.md#项目内使用) 安装。

## 用户 / AI 入口

- [用户与 AI 文档入口](./user/README.md)：建议阅读顺序和业务项目内入口。
- [架构](./user/architecture.md)：DSK 的定位、分层、状态流、资源分类和跨环境边界。
- [Schema DSL](./user/schema-dsl.md)：collection、field、relation 和系统资源的公开 API。
- [CLI 参考](./user/cli-reference.md)：参数、Plan 分类、退出码和 JSON 输出。
- [离线比较 d6s 快照](./user/offline-comparison.md) 介绍发布前只读检查、SDK 输入和报告。
- [Manifest 格式 V1](./user/manifest.md)：生成格式、源码摘要和关系展开约束。
- [兼容性](./user/compatibility.md)：认证环境、字段类型和关系支持范围。
- [配合 Directus 开发](./user/directus-development.md)：源码与 Data Studio 的分工、日常变更、系统资源和数据初始化。
- [开发规则](./user/development-rules.md)：Schema / DBML 命名、AI 编写约束、安全边界和危险操作。
- [更新记录](./user/changelog.md)：版本变更与待发布内容。

## 维护者文档

- [维护者文档入口](./maintainer/README.md)：发布、实现和测试文档的索引。
- [Roadmap 与产品边界](./maintainer/roadmap.md)：3.2.x 维护范围、消费项目职责和验收基线。
- [DSK 实现与验收](./maintainer/development.md)：模块职责、结果契约、测试和发布检查。
- [v3 测试计划](./maintainer/v3-test-plan.md)：Directus 系统模型资源的本地矩阵和跨环境测试矩阵。
- [历史需求](./maintainer/requests/README.md)：已实现需求的原始记录与验收参考。

每项规则只在对应文档维护，示例以公开 API 为准。`manifestVersion: 1` 是格式版本，包版本以 `package.json` 或 `dsk --version` 为准。
