# 兼容性

## 认证基线

DSK 3.2.0 要求 Node.js 22+，完整 playground 使用 Node.js 26。离线适配器已验证官方 `@directus/cli` **12.5.1 / 12.5.2** 的 JSON 文件与报告。详见[测试矩阵](../maintainer/v3-test-plan.md#v32-3-离线比较与官方-d6s)。

| Directus | 已验证 | 验证边界 |
| --- | --- | --- |
| 12.8.0 + PostgreSQL 18.7 | provisioning、二次 plan、官方 CLI 12.5.2 双目标 pull / diff / push、mirror、受限导出、scope、离线比较、含自定义权限的完整分发、Studio 只读角色和自定义权限 | 真实环境的审批和基线由项目负责 |
| 12.8.0 + SQLite（Node.js 26，playground） | 既有库副本迁移、隔离实例的 provisioning、受管登记、clean / reset、SQLite 索引、d6s、Studio 八类关系、翻译与字段条件 | 自定义权限的 Studio 交互在 PostgreSQL 上验收 |
| 12.7.0 + SQLite | Directus bootstrap、`dsk bootstrap` 默认初始化、doctor、schema apply / 二次 plan unchanged、seed、settings（含 `custom_css` / `module_bar` / theme overrides）、folders、presets、translations、roles / policies / access / permissions、>100 Translation Strings / 字段条件、clean / reset、d6s pull / diff / push / mirror 删除 | 自定义权限的 Studio 交互在 12.8.0 上验收 |

三套环境均已用完整 playground 核对 131 项 Schema、10 条 Seed、Studio 文章编辑，以及自定义权限关闭时的写入阻断和开启时的 35 条资源与会员 API。许可和实际覆盖范围见[测试矩阵](../maintainer/v3-test-plan.md#本轮发布前复验)。

其他 Directus 版本、数据库 vendor 和部署方式不在当前认证范围；需要时单独验证，不能把“代码接受”当作已认证。

## 从 3.1.0 升级

1. 保留现有配置。缺少 `managedResources` 或配置为 `enabled: false` 的项目继续按原模式同步。两版 SQLite 都验证了旧配置和[显式认领](./cli-reference.md#本地受管登记)。
2. 升级包后先运行 `dsk build`，审查并提交生成结果，再运行 `dsk build --check` 和 `dsk validate`。格式仍为 `manifestVersion: 1`，即使 DSL 没有改动，`generator.version` 的变化也会使旧产物无法通过 `--check`。
3. 核对 `dsk plan` 和 `dsk resources apply --dry-run`。新版本拒绝非布尔 `delete`、错误类型的引用，以及保留项对缺失或待删除资源的引用。旧版可能将字符串 `'false'` 写成 `true`，务必对照源码复查删除意图。

旧项目保留显式指定个人资源的能力。Access 和 Preset 省略的 `role`、`user` 以及 Preset 的 `bookmark` 均按 `null` 精确匹配。两项身份都省略的 Access 表示匿名授权。旧项目升级时请检查预览中的新增项，明确填写预期身份。Folder 省略 `type` 时仍按 `files` 匹配。

即使没有开启登记，CLI 只要声明了 Permission（含删除）就会核对持久权限记录总数。许可过滤或 API 限制造成缺项会在写入前停止。调整已有 Permission 和新增同策略 Access 须分批执行。创建请求不自动重发。恢复流程见[CLI 参考](./cli-reference.md#本地受管登记)。

命中待删 Folder 时检查 Files 和 Flows。受管删除还需要读取关系和对应引用字段，删除角色另查 Users 和 Shares。旧 SDK 的 `syncResources()` reader 不必实现新增接口，调用方负责保证权限记录读取完整，可提供 `hasReference()` 启用 Folder 外部引用检查。

## 关键约束

- 双方均为主键时，忽略 PostgreSQL 和 SQLite 对 `is_unique` 的表示差异。普通唯一约束及主键身份变化仍按危险变更处理。
- 已知 vendor 时，仅 SQLite 将 UUID 关系字段回读的 `string` 视为等价。未传 `databaseClient` 的旧 `createPlan()` 调用保留原行为。
- v12 自定义权限过滤、字段限制、validation 和 presets 依赖 `custom_permission_rules_enabled`。资源同步（包括 dry-run）会检查实际服务许可；未启用或查询失败时，在任何资源写入前停止，不移除规则降级。
- 全字段 permission 推荐明确声明 `fields: ['*']`，兼容旧的 `fields: '*'`。CSV 字符串按字段数组处理。缺省字段、受限字段或自定义规则仍需许可预检。
- `field.boolean()` / `field.toggle()` 默认添加 `special: ['cast-boolean']`，保证 SQLite API 返回布尔值。已有字段因此出现 `meta.special` dangerous 时，需要审查并独立变更。
- `dateTime` 表示不带时区的时间，Seed 使用 `YYYY-MM-DDTHH:mm:ss`；跨时区绝对时间使用 timestamp。
- Core 的 collection 等限额仍由 Directus 执行，DSK 不预留配额或绕过限制。

## SQLite 条件唯一索引兼容补丁

Directus 12.7.0 和 12.8.0 使用的 SQLite inspector 均会将单列条件唯一索引误报为全局唯一。12.8.0 在未打补丁时也复现了该问题。REST `/fields` 不提供索引条件，DSK 会继续严格比较 `schema.is_unique`。

在**运行 Directus 的项目**中按实际安装的版本选取补丁。补丁让 inspector 跳过 `partial = 1` 的索引，不修改数据库。复合唯一和条件唯一均不算字段全局唯一。同一字段另有全局唯一索引时，仍识别为全局唯一。

| Directus | `@directus/schema` | 补丁 |
| --- | --- | --- |
| 12.8.0 | 14.0.3 | [14.0.3 补丁](../patches/@directus__schema@14.0.3.patch) |
| 12.7.0 | 14.0.2 | [14.0.2 补丁](../patches/@directus__schema@14.0.2.patch) |

以 14.0.3 为例，将对应补丁复制到项目的 `patches/`，将以下配置合并到项目根目录的 `pnpm-workspace.yaml`。

```yaml
patchedDependencies:
  '@directus/schema@14.0.3': patches/@directus__schema@14.0.3.patch
```

执行 `pnpm install` 并提交补丁、配置和更新后的 lockfile，然后重启 Directus 以重建 schema 缓存，重新运行 `dsk plan`。发布包中的补丁位于 `node_modules/@deeptimes/directus-schema-kit/docs/patches/`。仅升级 DSK 不会自动修补其他项目或 Docker 镜像中的 Directus 依赖。

补丁锁定具体版本，升级 Directus 或 inspector 时必须重新核对，不能强行应用到其他版本。条件索引的创建、迁移与删除仍由业务项目独立管理，DSK 不据此管理索引生命周期。

## 工具链

| 项目 | 支持范围 |
| --- | --- |
| Node.js | 22+ |
| Manifest | 格式 V1 |
| 操作系统 | CI 使用 Linux；日常开发支持 macOS |

## Field Type 映射

| 类别 | DSK / Directus Field Type |
| --- | --- |
| 标量 | `bigInteger`, `boolean`, `date`, `dateTime`, `decimal`, `float`, `integer`, `json`, `string`, `text`, `time`, `timestamp`, `binary`, `uuid` |
| 逻辑 | `alias`, `hash`, `csv` |
| Geometry | `geometry`, `geometry.Point`, `geometry.LineString`, `geometry.Polygon`, `geometry.MultiPoint`, `geometry.MultiLineString`, `geometry.MultiPolygon` |
| 不开放 | `unknown`（Directus 内部兜底） |

Interface 与 Field Type 分离。Markdown、Tags、Code、Toggle 分别映射到 Directus interface，不是新的 Field Type。

## Relational Type 映射

| Directus relational type | DSK API | 展开资源 |
| --- | --- | --- |
| M2O | `relation.m2o()` / `field.m2o()` | 外键字段 + relation |
| O2M | `relation.o2m()` | 多方外键 + relation + 一方 alias |
| File / Image | `relation.file()` / `relation.image()` | Directus 单文件专用界面、`special: file`、预览显示与 MIME 限制 |
| M2M | `relation.m2m()` | junction + 两个外键 + 两条 relation + alias |
| Files | `relation.files()` | Directus Files 专用 alias、隐藏 junction、缩略图展示与 MIME 限制 |
| Translations | `relation.translations()` | translations junction + languages relation + alias |
| M2A | `relation.m2a()` | junction + discriminator + nullable-target relation + alias |

接口依据以 [Directus 12.7.0 字段常量](https://github.com/directus/directus/blob/v12.7.0/packages/constants/src/fields.ts) 和 [Relation 类型](https://github.com/directus/directus/blob/v12.7.0/packages/types/src/relations.ts) 为准。
