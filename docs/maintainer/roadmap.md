# Roadmap 与产品边界

本文替代原 PRD，作为当前产品需求与验收基线。DSK 是多个 Directus 项目共用的声明式数据模型与资源管理工具。当前以 3.2.1 为基线，优先通过 3.2.x 补丁修复缺陷、加固安全性并补充回归测试。暂停大型功能扩展，待实际消费项目积累使用反馈后再评估下一阶段。

## 产品原则

1. **正式模型以代码为准。** `dsk/` 中的声明是正式业务数据模型的唯一来源。Data Studio 供临时建模和验证使用。需要保留的模型先回写 DSL，再构建和审查。只在 Studio 创建的模型视为临时资源。
2. **本地开发环境允许破坏性重建。** `clean`、`clear`、`reset` 服务于开发阶段的清理和重建。按各自范围处理临时模型和数据，保留危险操作确认以及系统结构、必要管理员、Settings 和 License 保护。普通 `apply` 不自动删除未声明资源。
3. **开发与生产隔离。** DSK 在线命令仅用于本地开发实例，包含用于开发的私网实例。生产凭据与开发凭据分离。DSK 只离线读取和比较官方 d6s 导出文件，消费项目负责调用 d6s、决定发布、备份和恢复。

## 3.2.x 维护范围

- 维护本地开发初始化、Schema / Fields / Relations 的声明、校验与应用，覆盖八类系统资源、Seed 校验与幂等执行、Manifest 生成与新鲜度检查。
- 维护受管登记、身份匹配、漂移检测与只读 `dsk status`。Roles、Policies、Access 和 Permissions 仍是完整的受管权限链，保留许可、分页、继承、匿名授权与混合绑定检查。
- 维护官方 d6s 导出文件的离线读取、完整性校验和双向差异比较，保持 SDK、CLI 与 Manifest V1 兼容。

| 范围调整 | 责任归属 |
| --- | --- |
| Git 式三方比较 | 暂缓。仅比较本地声明与目标快照，来源快照可补充证据，不推断历史归因 |
| PostgreSQL 物理结构与索引检查 | 消费项目按数据库情况负责。保留 DSK 对已有导出属性的核对 |
| 个人直接授权审计 | 消费项目按业务规则负责。DSK 继续校验影响角色或匿名访问的授权 |
| 发布基线管理 | 暂缓，未来由消费项目的发布工具负责 |
| 自动合并与冲突解决 | 不纳入。差异由开发者人工处理 |

消费项目决定发布条件，负责服务器操作、专项检查、备份和回滚。建议仅在本地声明与目标环境一致且所有必要检查完成后发布。发现差异、证据不足、输入错误或执行失败时停止发布。报告判定见[离线比较](../user/offline-comparison.md#如何读报告)。

## 当前交付（v3.2）

DSK 面向本地 Directus 项目，让数据模型和基础资源可以通过代码审查、离线校验和可重复初始化维护。它通过 Directus API 工作，不需要安装 Data Studio 扩展。

| 能力 | 当前交付 |
| --- | --- |
| 工作区 | `init` 幂等创建 `dsk/` 并生成平台默认层；`bootstrap` 执行本地 build → validate → apply → resources apply；`doctor` 诊断项目与配置 |
| Schema | 严格 TypeScript DSL；八类关系 blueprint；Markdown、Tags、Code、Toggle helper |
| Manifest | 扁平、确定性 JSON，格式版本为 `manifestVersion: 1`，带源码 SHA-256 摘要；`build --check` 检查新鲜度 |
| 变更 | 离线 validate；只读 plan；全量预检后执行安全 create/update |
| 基础数据 | 版本化 JSON seed，自然键 upsert 和跨集合／同集合引用 |
| 系统资源 | settings、folders、roles、policies、access、permissions、presets、translations |
| 受管登记与漂移检查 | 新项目默认登记，旧项目通过 `resources adopt` 接入。`status` 只读检查本地实例，离线 SDK 比较官方 d6s 快照与 Manifest |
| 清理 | `clean` 清空全部自定义集合记录；`reset` 完整清理业务环境并保留管理员和基础配置；`clear` 删除声明的自定义集合及指向它们的自定义关系字段，含未声明集合上的字段。真实删除必须确认 |
| 工程化 | 文本／版本化 JSON 输出、稳定退出码、凭证脱敏 |

DSK 3.2.1 要求 Node.js 26+ 和 Directus 12.x 稳定版（最低 **12.8.0**）。当前维护基线为 Directus 12.8.0 + PostgreSQL 18.7 / SQLite，官方 `@directus/cli` 使用 **12.5.2**。覆盖范围见[兼容性](../user/compatibility.md)。

**`manifestVersion: 1` 的含义**：它是 `dsk/generated/manifest.json` 的**格式版本**，不是 DSK 产品版本，也不是 Directus 版本。它定义 build / plan / apply 之间的 JSON 契约；格式发生不兼容变化时才升级为 V2，并要求重新 build 和迁移。

## v3.0 已交付（3.0.0）

v3.0 的主题是 **Directus 系统模型资源全覆盖 + 逐项验收 + 本地安全硬边界**。v3.0 不把 DSK 变成生产部署工具；跨环境仍由官方 `d6s` 完成。

v3.0 已合并到 `main`（merge commit `7c603cf`），并在 3.1.0 发版时与 v3.1 一起纳入[更新记录](../user/changelog.md)。

| 编号 | 目标 | 优先级 | 当前状态 | v3 完成条件 |
| --- | --- | --- | --- | --- |
| V3-1 | 生产写入硬保护 | P0 | 代码与单元测试已实现，待 v3 命令级矩阵 | `safety.environment` 只接受 `development`；`allowedHosts` 默认 loopback、`10.0.0.0/8`、`192.168.0.0/16`、`.local`，默认阻止 `172.16.0.0/12` 和公网；`doctor` 与所有写命令统一校验；覆盖测试 |
| V3-2 | Settings 系统配置 | P0 | 已实现，单元测试与 Directus API 验证通过 | 受控 scalar settings 声明（如 project name、default language、color）；只更新声明字段；环境本地 / 敏感字段排除；`reset` 继续保留；本地 + d6s 测试 |
| V3-3 | Folders / 文件管理目录 | P0 | 已实现，单元测试与 API 验证通过 | 稳定键加入 `type`（files / flows）；`name + parent + type`；重命名、移动、删除、文件引用阻断；测试 |
| V3-4 | Presets / 书签 | P0 | 已实现，单元测试与 API 验证通过 | global / role / personal preset、tabular、bookmark、collection、role；personal preset 不跨环境；重复执行收敛；测试 |
| V3-5 | Translations | P0 | 已实现，单元测试与 API 验证通过 | 多语言、`key + language`、>100 分页、更新 / 删除 / 空文字 / Unicode；测试 |
| V3-6 | 权限链 roles / policies / access / permissions | P0 | 已实现，单元测试与简单权限链验证通过 | 名称契约、id_map、admin_access 审查、user-scoped 排除、Public policy；跨环境无重复；测试 |
| V3-7 | d6s 发布契约 | P0 | release checklist 已定；scope / pull / diff / push / id_map / mirror / rename 跨环境矩阵通过 | CLI 版本 pin、project `resources` / `excludeResources`、`--roles` / `--no-*`、`id_map`、release checklist |
| V3-8 | v3 测试矩阵 | P0 | 本地 API、license 自定义权限过滤、>100 翻译、SQLite 补丁、clean/reset、d6s 基础矩阵通过。incomplete pull、多 target id_map 见 V3.2-3 | playground 本地矩阵 + 双实例 d6s 矩阵；每类资源 create / update / unchanged / delete / conflict / drift |
| V3-9 | Manifest / 兼容性 | P1 | settings / folders / presets 校验已纳入 Manifest 格式 V1，暂不引入 V2 | 新资源类型是否需要升级格式版本；若需要提供迁移；否则明确 V1 扩展 |
| V3-10 | Flows / Operations / Dashboards / Panels | 非目标 | 暂停扩展 | 无当前交付计划 |
| V3-11 | Users / 内容 / 文件数据同步 | 非目标 | 明确边界 | 各环境自管；需要时独立设计，不用 DSK / d6s 做内容同步 |
| V3-12 | 补全 Directus 12.x 认证 | P0 | 三套环境通过 Studio 文章编辑与自定义权限 API。12.8.0 验证八类关系、条件、翻译、只读角色及有许可的 Studio 字段限制、校验与预设值。见[验收记录](./v3-test-plan.md#本轮发布前复验) | 自定义权限规则与 Studio 实际行为一致 |

### v3 系统模型覆盖清单

| Directus 系统模型 | v3 处理 |
| --- | --- |
| collections / fields / relations | 保持现有 Schema 能力 |
| roles | 验证 + 跨环境名称契约 |
| policies | 验证 + `admin_access` / Public policy |
| access | 验证 + user-scoped 排除 |
| permissions | 验证 + license / 自定义规则 |
| folders | 增加 `type` 稳定键；media / flow 目录测试 |
| presets | 书签 / 默认视图；global / role；personal 排除 |
| translations | 多语言 / 分页 / 更新 / 删除 |
| settings | v3 新增受控声明 |
| flows / operations | 暂停扩展 |
| dashboards / panels | 暂停扩展 |
| users / files / items | 非目标，环境自管 |
| activity / revisions / notifications | 非目标，审计 / 内容数据 |

### v3 验收方式

- **本地矩阵**使用当前 `playground` 的隔离副本及独立 PostgreSQL 实例。
- **跨环境矩阵**使用同版本、同数据库 vendor 的一次性 dev 和一个或多个 target，通过 `d6s` profile 连接，不使用生产凭证。
- 每类资源至少覆盖：create、update、重复 apply `unchanged`、显式 delete、冲突、drift。
- d6s 至少覆盖：scope、`pull`、`diff`、`push merge`、`id_map`、重复 push `unchanged`、scope 排除、`mirror` 门禁、版本不一致阻断。
- 详细清单见 [v3 测试计划](./v3-test-plan.md)。

## v3.1 目标（3.1.0）

v3.1 的主题是 **平台默认初始化**。目标是让新项目自动获得统一的 settings、global preset 和 translations 默认，而不是每个项目手动设置。

| 编号 | 目标 | 优先级 | 完成条件 |
| --- | --- | --- | --- |
| V3.1-1 | Settings 扩展 | P0 | 支持受控 `custom_css`（字符串）、`module_bar`（模块数组）、`theme_light_overrides` / `theme_dark_overrides`；校验结构、合并策略和敏感字段排除；API / Studio 回归 |
| V3.1-2 | 平台默认层与 `dsk bootstrap` | P0 | `init` 脚手架默认层；`bootstrap` 本地 dev only、幂等；默认 settings（custom_css / module_bar）、`directus_presets` global preset、translations；项目声明覆盖默认层；`reset` 后可重建 |

当前状态：**v3.1 已发布为 3.1.0**：V3.1-1 Settings 扩展、V3.1-2 `bootstrap` 与平台默认层均已实现，并通过隔离实例验证。

### v3.1 不在范围

- 受管资源状态、Studio drift、`dsk status`：移到 v3.2。
- d6s 扩展矩阵和兼容性 patch 维护：移到 v3.2。
- Flows / Operations / Dashboards / Panels：不在当前维护范围。
- Schema collection / field 重命名、类型变更、存量数据迁移。
- Users / 业务内容 / 文件数据同步。
- DSK 直连生产；生产仍由 d6s 发布。

v3.1 建议实现顺序：Settings 扩展 → 平台默认层 / bootstrap。

## v3.2 已交付（3.2.0）

| 编号 | 目标 | 优先级 | 实现与验证 |
| --- | --- | --- | --- |
| V3.2-1 | 受管资源状态与 Studio drift | P0 | 新项目默认登记，旧项目显式接入。核对完整身份、匿名授权及继承链。已有 Permission 变更与新增 Access 分批执行。受管删除核对业务及系统扩展外键。只登记已成功的写入，reset 仅对已枚举类型对账 |
| V3.2-2 | `dsk status` / drift 报告 | P1 | 只读检查 Schema、资源和 Manifest 入口文件摘要。保留局部诊断，CLI 和 SDK 共用嵌套凭证识别。连接失败返回 4。发布前用 `build --check` 复查完整生成结果 |
| V3.2-3 | d6s 离线比较 SDK 与发布矩阵 | P1 | `readD6sSnapshot()`、`compareSnapshot()` 核对分组、关系、系统集合扩展、两端身份与授权、采集完整性、版本、vendor 和映射。补充声明不能更换业务键。双目标、混合采集范围和两端各只导出 9/40 条权限均已实测 |
| V3.2-4 | 兼容性维护 | P1 | 保留 Manifest V1 和旧 SDK reader。创建结果不确定时停止并提示重读。修复 M2A 子项编辑。已验证 `@directus/schema` 14.0.3 SQLite partial index 补丁。15.x 不在本次验证范围 |

离线 SDK 默认检查完整 Schema 和七类配置，Settings 按声明检查。复用本地 Schema 比较、资源身份及授权规则，保留 Manifest V1 和原命令契约。SDK 只读取调用方提供的材料，不维护跨环境状态或执行发布。已提供的混合角色与用户绑定会阻断，官方未导出的绑定需要发布方独立核实。详见[离线比较](../user/offline-comparison.md)、[旧项目升级](../user/compatibility.md#从-310-升级)和[验证矩阵](./v3-test-plan.md#v32-3-离线比较与官方-d6s)。

## 当前不做

- 字段或 collection 自动重命名、类型变更和存量数据迁移。
- 普通 apply 删除未声明资源、通用 down migration 或事务回滚。
- 测试、预发布、生产环境发布，以及 Directus 实例间同步。跨环境发布由 Directus 官方 Environment Sync（`d6s`）承担；DSK 保持本地开发定位，不扩展生产写入，也不替代官方备份／恢复能力。官方 `schema snapshot` 只覆盖 Schema，不包含 roles / policies / access / permissions 等配置资源，详见[环境与发布](../user/directus-development.md#环境与发布)。
- Web 管理界面、不受约束的自定义执行器或生命周期钩子。

遇到这些需求应先确认产品范围，不能通过绕过 Plan 或直接写数据库实现。

## 交付验收基线

- init 不覆盖已有文件，dry-run 不写入，非 Directus 项目不生成工作区。
- 相同源码生成字节级稳定、无解析后 secret、通过 JSON Schema 校验的 Manifest。
- validate 发现重复定义、无效关系、缺失引用和过期 Manifest。
- 首次 apply 建立完整 Schema，二次 plan 无可执行差异；seed 和八类系统资源重复执行收敛。
- 八类关系通过认证环境的构建、校验、应用和幂等检查，并在 Data Studio 正常编辑。
- conflict/dangerous 在任何 Schema 写入前阻断全部操作；危险操作有独立确认且始终保护系统集合。
- 三个清理命令的文本预览和执行均提示目标实例。地址规则不能证明实例用途，开发工作区不得配置生产凭据。
- `clear` 按完整 Manifest 删除声明的自定义集合，先清除相关自定义关系字段。未声明集合指向目标的字段及其数据也会删除，外部集合保留。按现有确认方式执行，单独列出外部字段及其指向，不因这些引用阻断或要求额外参数。
- clean/reset 覆盖未声明的自定义集合，清理前全量检查引用；保留 settings、初始管理员及授权链、系统 Public policy 和运行／License 配置；reset 删除普通用户、业务授权配置和上传文件，重复执行安全。
- 版本化 JSON 输出、退出码和敏感值脱敏保持兼容。危险操作在身份不明、权限读取不完整或保护项无法核实时阻断。失败时如实报告已执行项和不确定结果。
- `status` 只读。离线 SDK 不联网、不执行 DSL、不改写导出文件或受管登记。范围内任一必要证据缺失时不得判为一致，即使没有已知差异。
- 用隔离环境和合成数据验证缺陷并补回归测试。重大架构、API 契约或破坏性行为调整须先讨论。

具体开发规则见 [开发规则](../user/development-rules.md)，验证方法见 [DSK 实现与验收](./development.md)。若产品需求与建模规范冲突，以本文为准，并在变更说明中明确冲突。
