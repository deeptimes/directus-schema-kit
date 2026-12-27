# Directus Schema Kit (DSK)

Directus Schema Kit 是面向 Directus 本地开发项目的声明式 Schema Provisioning 工具。TypeScript DSL 负责人工编写，版本化 JSON Manifest 负责校验、规划和执行边界。

**DSK 3.2.1 要求 Node.js 26+ 和 Directus `>=12.8.0 <13` 正式版**。当前仅验证 Directus 12.8.0（PostgreSQL 18.7 / SQLite）。跨环境同步推荐固定 `@directus/cli@12.5.2`。详见[兼容性与升级说明](./docs/user/compatibility.md)。

## 使用原则

1. **正式模型以代码为准。** `dsk/` 声明是正式业务数据模型的唯一来源。只在 Data Studio 创建的模型视为临时资源，需要保留的改动先回写 DSL。
2. **本地开发环境可清理重建。** 清理可能删除临时模型和数据。普通 `apply` 不自动删除未声明资源。
3. **开发与生产隔离。** 在线命令仅连接本地或私网开发实例，开发与生产凭据分离。跨环境同步由消费项目调用官方 d6s，DSK 只离线比较导出文件。

## 当前实现

- 固定、严格类型的 `collection()`、`field.*()`、`env()`、`ref()` DSL。
- `dsk init`：识别 Directus 项目，幂等创建统一的 `dsk/` 工作区，支持 `--dry-run`。
- `dsk build`：确定性加载目录化 DSL，展开字段关系并生成带 SHA-256 源码摘要的 Manifest。
- `dsk build --check`：检查 Manifest 是否最新，不写文件。
- `dsk validate`：离线校验配置、Manifest 语义、源码新鲜度和 JSON seed。
- `dsk plan`：只读获取本地 Directus 状态，分类 create、update、unchanged、conflict 和 dangerous。
- `dsk apply`：全量预检后按依赖顺序执行安全 create/update，默认阻断 conflict/dangerous。
- `dsk seed`：严格 JSON Seed，自然键 upsert、跨集合/同集合引用以及 plan/apply。
- `dsk resources apply`：settings、folders、roles、policies、access、permissions、presets、translations 同步。
- `dsk status` 只读检查本地 Schema、资源漂移和受管登记。
- [离线比较 SDK](./docs/user/offline-comparison.md) 通过 `readD6sSnapshot()`、`compareSnapshot()` 检查官方导出的覆盖范围与双向差异。
- `--cwd`、`--config`、`--format json` 与稳定错误退出码。

## 开发环境清理

| 命令 | 删除范围 |
| --- | --- |
| `dsk clean` | 清空全部自定义集合的记录，包括未声明集合。保留结构和权限配置 |
| `dsk clear` | 删除 Manifest 声明的自定义集合及其数据。未声明集合仍保留，但指向清理目标的关系字段及其数据也会删除 |
| `dsk reset` | 删除全部自定义集合及数据、普通用户、业务权限、预设、上传文件和文件夹。保留必要管理员及授权链、系统 Public policy、Settings 和 License 配置 |

先用 `--dry-run` 核对文本计划中的目标实例、删除范围和实际 `PUBLIC_URL`。私网地址也可能指向生产实例。真实清理需交互确认或显式 `--confirm`，不保证事务回滚。详见[清理命令与保护规则](./docs/user/cli-reference.md#开发环境清理)。

## 开发

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

## 项目内使用

在已有 Directus 项目中安装。连接实例前，在项目的 `.env` 或 shell 中配置开发实例的 `PUBLIC_URL` 和管理员的 `ADMIN_TOKEN`。先核对 `doctor` 和预览结果，再执行写入。

```bash
pnpm add -D @deeptimes/directus-schema-kit
pnpm dsk init
pnpm dsk doctor
pnpm dsk build
pnpm dsk validate
pnpm dsk plan
pnpm dsk apply --dry-run
pnpm dsk apply
pnpm dsk seed --dry-run
pnpm dsk seed --plan
pnpm dsk seed
pnpm dsk resources apply --dry-run
pnpm dsk clean --dry-run
pnpm dsk clear --dry-run
pnpm dsk reset --dry-run
```

官方 Environment Sync（`d6s`）同时同步 Schema 与 Configuration。官方 `schema snapshot` 只覆盖 Schema，不包含 roles / policies / access / permissions 等配置资源。发布前需确认声明与目标一致且必要检查全部完成。发现差异、证据不足或检查失败时停止发布，交由开发者处理。详见[环境与发布](./docs/user/directus-development.md#环境与发布)。

`build` 会执行可信的项目 TypeScript 源码；后续 `plan/apply` 执行层只允许消费 `dsk/generated/manifest.json`。

开发文档见 [文档首页](./docs/README.md)：[用户/AI 入口](./docs/user/README.md)、[维护者入口](./docs/maintainer/README.md)、[架构](./docs/user/architecture.md)、[Roadmap](./docs/maintainer/roadmap.md)、[配合 Directus 开发](./docs/user/directus-development.md)、[开发规则](./docs/user/development-rules.md) 和 [DSK 实现与验收](./docs/maintainer/development.md)。命令与格式细节见 [CLI 参考](./docs/user/cli-reference.md)、[Schema DSL](./docs/user/schema-dsl.md)、[Manifest 格式 V1](./docs/user/manifest.md) 和 [兼容性](./docs/user/compatibility.md)。
