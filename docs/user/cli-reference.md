# CLI 参考

DSK 要求 Node.js 26+ 和 Directus `>=12.8.0 <13` 正式版。当前验证范围见[兼容性](./compatibility.md)。

## 全局参数

全局参数写在子命令前：

```bash
pnpm dsk [--cwd <path>] [--config <path>] [--format text|json] <command>
```

| 参数 | 说明 |
| --- | --- |
| `--cwd <path>` | Directus 项目或其子目录，默认当前目录 |
| `--config <path>` | 相对项目根目录的配置文件，默认 `dsk/config.json` |
| `--format text\|json` | 人工可读或机器可读输出，默认 `text` |
| `--version` | 输出安装的包版本 |

## 项目配置与安全边界

`dsk/config.json` 的 `safety.environment` 必须显式为 `development`；在线命令在连接前统一校验，缺失或非 `development` 直接拒绝。`safety.allowedHosts` 可追加私网 IP / CIDR；默认只允许 `localhost`、`127.0.0.0/8`、`::1`、`10.0.0.0/8`、`192.168.0.0/16`、`.local`，`172.16.0.0/12` 与公网默认拒绝。`doctor` 会输出解析出的 host、命中的规则和是否允许。

项目环境文件默认是 `dsk/../.env`，按 Node.js `parseEnv` 规则读取，含 `#` 的值请加引号。`env.allowedVariables` 中的同名 shell 变量优先。`PUBLIC_URL` 可以有子路径，不能包含账号、密码、查询参数或片段。请求不跟随重定向，请直接配置最终地址。

**执行前核实实例。** 允许的地址可能属于不同的开发实例。先核对 shell、环境文件、`dsk doctor` 的目标和实际项目。启用受管登记时，先用 `dsk status` 确认读取完整且已有绑定为 `active`。已有登记时 `reset` 会检查 `project_id`，`clean`、`clear`、独立的 `apply` 和 `seed` 不执行这项校验。目标不明时不要执行写入。

## 命令

| 命令 | 作用 | 是否连接实例 | 是否写入 |
| --- | --- | --- | --- |
| `init [--dry-run]` | 幂等初始化 `dsk/` 工作区 | 否 | 创建缺失文件 |
| `build [--check]` | 编译 DSL，生成或检查 Manifest | 否 | 默认写 Manifest |
| `validate` | 校验配置、Manifest、DSL 入口摘要和 seed | 否 | 否 |
| `doctor` | 诊断项目、版本、环境变量和工作区 | 否 | 否 |
| `plan` | 比较 Manifest 与 Directus 当前状态 | 是，只读 | 否 |
| `status` | 检查 Manifest 入口摘要、Schema 差异、受管和未声明资源 | 是，只读 | 否 |
| `resources adopt [--dry-run] [--confirm]` | 认领现有资源并启用受管登记 | 是，只读 | 默认只写本地 |
| `bootstrap [--dry-run]` | 首次本地初始化：build、validate、apply Schema、resources apply | 是 | 默认写入 |
| `apply [--dry-run]` | 执行安全的 Schema 创建和更新 | 是 | 默认写入 |
| `seed [path] [--dry-run\|--plan]` | 校验、规划或幂等应用 seed | `--dry-run` 否，其余是 | 默认写入 |
| `resources apply [--dry-run] [--confirm-destructive]` | 同步系统资源 | 是 | 默认写入 |
| `clear [--dry-run] [--confirm]` | 删除声明的自定义集合及指向它们的自定义关系字段 | 是 | 需交互确认或 `--confirm` |
| `clean [--dry-run] [--confirm] [--admin-user <id>]` | 清空实例全部自定义集合记录，保留结构和配置 | 是 | 需交互确认或 `--confirm` |
| `reset [--dry-run] [--confirm] [--admin-user <id>]` | 完整清理开发业务环境，含上传文件 | 是 | 需交互确认或 `--confirm` |

`build --check` 只检查现有 Manifest 是否最新。`bootstrap` 只在本地 dev 使用，按 build → validate → plan → apply → resources apply 执行；任何 Schema 冲突 / dangerous 或 resources 阻断都会停止后续阶段。它不执行 seed，重复执行应收敛为 unchanged。`bootstrap --dry-run` 仍会在本地生成 Manifest，实例侧只读。`seed --dry-run` 仅做本地结构校验；要查看实例上的 create/update/unchanged，使用 `seed --plan`。Seed 只写业务集合。引用按 `scope` 依赖解析，再按解析后的自然键匹配。实例自然键重复、引用不唯一或缺少有效主键时停止。

## 本地受管登记

新工作区默认启用 `managedResources.enabled`。旧配置缺少此项或设为 `false` 时保留原有资源同步行为。旧项目接入前先更新 Manifest，再检查认领范围。

```bash
pnpm dsk build
pnpm dsk status
pnpm dsk resources adopt --dry-run
pnpm dsk resources adopt
```

认领成功会启用配置、补齐 `dsk/.gitignore`，并把当前实例的登记保存在 `dsk/.managed-state.json`。团队提交配置和忽略规则，每台电脑独立维护登记。认领不修改 Directus，实际同步仍用 `resources apply` 或 `bootstrap`。

- **日常开发**。创建成功后登记返回的 ID。已有资源业务键唯一、声明属性一致且无身份或授权冲突时，实际同步会自动认领。`status` 与 `--dry-run` 只预览认领。登记丢失后按同样规则恢复。如果准备创建的类型还有未匹配对象，先核对是否改过名。
- **出现阻断**。先看 `status`。已登记 ID 疑似改名或移动时，恢复原值或先对齐 DSL 和实例，再重新检查。重复匹配、不同声明争用同一 ID 和未确认身份的删除均不可强制认领。
- **关联身份**。保留项引用的父级、角色和策略必须能按 ID 唯一找到。同批待建对象使用对应类型的 `ref()`。未受管对象用脱敏业务键显示。
- **新增授权**。新旧项目都先更新或删除同一策略已有的 Permission，确认成功后再新增 Access。否则同步中断时，新绑定可能继续享有旧权限。新建策略、绑定和新规则仍可同批初始化。
- **分批调整授权**。新旧项目均须先撤销 Access 并核实成功，再新增或修改该策略的 Permission 或调整策略授权属性。更换父角色时，先完成新祖先链上的 Access 撤销、Policy 授权调整和已有 Permission 的更新或删除，再修改 `parent`。整链删除仍按依赖逆序执行。
- **匿名访问**。使用 Public 时核对默认策略和唯一的默认匿名 Access，包括直接引用 ID 的情况。内置管理员和 Public 不能按普通资源补建。其他策略上 `role` 和 `user` 同为 `null` 的绑定也影响访客，须显式声明或解除。若要撤销匿名 Access 并修改同一策略的授权或 Permission，先单独撤销并检查成功，再执行变更。
- **管理员权限**。核对角色自身、每一级 `parent` 和祖先的授权。调整继承时先断开不应提权的下游角色。只要写入途中可能给未核对的子角色提权，预检就会阻断。向实际授予管理员权限的策略新增 Access 时，计划标记 `dangerous: true`。撤销已核对的绑定仍需确认删除，成功后无需重复认领。
- **个人绑定**。仅指定用户的 Access 不认领，也会阻止其策略提权。若同时指定 `role` 和 `user`，同角色的其他成员也可能获得权限。受管模式会阻断，请在实例中核实并拆分授权。`--confirm` 不能绕过这些检查。
- **关联删除**。受管模式按实际 ID 检查保留的 Access、Permission、Preset、子角色、子目录及 Settings 引用。删除角色另查 Users、Shares，删除目录另查 Files、Flows。还会通过 `/relations` 核对业务集合和系统集合扩展的外键。仍有引用、无法读取或无法确定时阻断，即使数据库配置为 CASCADE 或 SET NULL。先解除外部引用，再按依赖逆序删除。完整 `reset` 的清理范围不变。
- **人工复核**。对于未登记对象的属性差异、敏感授权变化、同名替换、资源缺失或实例切换，先用 `resources adopt --confirm --dry-run` 预览整批结果。核对后再执行 `resources adopt --confirm`。预览会保留待复核字段与原因。已确认的 TFA、IP 限制或权限过滤被取消也需要重新复核。关键授权字段不可读时禁止强制认领。缺失项会解除失效登记，下次同步可重建。显式删除仍需 `resources apply --confirm-destructive`。
- **清理与重建**。`clean` 和 `clear` 保留登记。`reset` 验证成功后仅对最终快照枚举的 Folders、Roles、Policies、Access、Permissions 和 Presets 释放已不存在的 ID，中断时只释放已成功删除的 ID。Settings 和 Translations 的登记保留。若翻译已在 Studio 删除，`status` 仍报告 `missing-managed`，核对后用 `resources adopt --confirm` 解除失效登记，再同步重建。
- **恢复**。先检查 `completed`、`failure` 和 `notExecuted`。创建请求不会自动重发，响应丢失时记录可能已经存在。先运行 `dsk status` 和 `dsk resources apply --dry-run` 核对业务键、数量及授权，再同步或认领。已完成的变更不自动回滚。登记和授权摘要只跟随成功操作更新，若保存失败需先核实实例。数据库重建导致 `project_id` 改变时先确认切换，保留相同标识的克隆无法仅凭此标识区分。

`pnpm dsk --format json status` 只比较本地开发实例与当前声明，未声明项仅提示，不检查 Seed、业务记录或发布文件。JSON 报告包含 `reportVersion: 1`、`complete`、`blocked`、`binding`、`manifestFresh`、`schema`、`resources` 和 `diagnostics`。

- `manifestFresh: true` 表示 [DSL 入口文件摘要](./manifest.md#新鲜度检查)一致。摘要不符时在连接前以退出码 `2` 拒绝。发布前仍需运行 `dsk build --check`，复查共享模块、依赖与生成器版本对结果的影响。
- 成功读取但有阻断项时退出码为 `3`。例如 `CUSTOM_RULES_DISABLED` 表示当前许可不支持声明的自定义权限规则。
- 读取不完整或无法唯一解析 `systemRef('policies.public')` 时退出码为 `4`，报告保留可核对的结果并标记 `complete: false`、`blocked: true`。权限记录数量不符时，`INCOMPLETE_READ` 提供 `expected` 和 `received`，相关声明显示 `unknown`，不会推断为待创建。

## 开发环境清理

`clean`、`clear` 和 `reset` 仅适用于可重建的本地开发环境。文本预览、交互确认和 `--confirm` 执行前都会提示本次连接的目标实例，仅显示协议、主机和端口。若多个实例共用同一地址并靠子路径区分，另行核对实际 `PUBLIC_URL`。提示不改变 `project_id` 的[校验范围](#项目配置与安全边界)。

`--dry-run` 与 `--confirm` 互斥。交互默认拒绝。JSON 或非交互模式未提供 `--confirm` 时只返回计划。JSON 保持原有结构，不混入文本提示。`safety.clearEnabled: false` 禁用这三个命令的删除操作。

```bash
pnpm dsk clean --dry-run       # 清空业务记录的预览
pnpm dsk clear --dry-run       # 声明集合及相关自定义关系字段的删除预览
pnpm dsk reset --dry-run       # 完整清理的预览
pnpm dsk reset                 # 展示计划后 y/N 确认，默认拒绝
pnpm dsk reset --confirm       # 脚本中明确授权完整删除
```

### clean 和 reset 的范围与保护

- `clean` 删除实例中全部自定义集合的记录，包括未在代码中声明的集合；保留集合、字段、关系、用户、权限、文件和文件夹。业务记录间可空引用先置空，非空引用按依赖删除；无法安全处理的非空循环在写入前阻断。
- `reset` 删除全部自定义集合及数据、非保留用户、业务 roles/policies/access/permissions、presets、上传文件和文件夹。通过 Directus Files API 删除实际存储文件及缩略图，不直接遍历或删除上传目录。API 无法检查没有文件记录的孤立存储对象。
- 两者保留 `directus_settings` 全部配置及管理员账号、密码与完整授权链；reset 也保留系统 Public policy 和其 Public 授权关联。Public／管理员 policy 中针对目标业务集合的 permissions 删除，其他 permissions 保留。
- 当前认证管理员始终保留。初始管理员优先通过 `.env` 的 `ADMIN_EMAIL` 定位；可用 `--admin-user <id>` 明确指定额外保留的初始管理员。未提供二者时，使用当前认证管理员，**应使用初始管理员的 ADMIN_TOKEN**；API 没有标记哪个用户是创建实例时的管理员。保留账号必须激活且具备有效管理员授权。
- License、环境配置和系统表保持原样；不运行 bootstrap、不删除数据库文件、不重新创建管理员。
- settings、保留管理员（例如头像）或其他保留资源引用待删文件、文件夹、角色或策略时，全量阻断并列出引用源。不会通过级联删除或置空这些引用绕过；需自行决定如何调整引用后重新预览。
- 计划标注代码声明项与实例未声明项，并列出集合记录数、字段、关系、资源 ID 和保留项。两条命令都覆盖整个实例的自定义部分，不能按文件局部执行。
- 确认后重读实例，已知引用冲突或计划变化在写入前阻断。执行首项失败即停止，报告已完成项；不承诺事务回滚，也不能排除执行中的并发修改。运行期间应暂停其他业务写入。
- 无法完整枚举权限（例如许可过滤）、未知系统引用、不可解除的主键外键循环或 singleton 底层存在多条隐藏记录时拒绝清理。Directus 12 已配置 deployment 时，子项 API 带同步副作用，reset 会阻断并要求先处理；不通过带写入副作用的 GET 完成 dry-run。用户会话、OAuth 授权及审计／通知记录按 Directus 内置用户生命周期处理。
- 执行后重读并验证 settings、保留用户和管理员授权未变且无剩余清理目标；clean 额外验证结构和全部资源配置未变。重复执行安全。

### clear 的外部关系字段

`clear` 删除完整 Manifest 声明的自定义集合及数据。只在 Studio 创建的模型视为临时模型。若未声明集合中的关系字段指向清理目标，`clear` 会在删除集合前删除该字段及其数据。文本计划单独列出这类字段，例如：

```text
目标实例：http://localhost:8055（仅限本地开发，请核对地址）
Clear 删除计划：
  delete field outside.parent
  delete collection parents
汇总：1 个关系字段，1 个集合
警告：以下 1 个外部关系字段及其数据将被删除，所在的未声明集合保留。
  outside.parent → parents
```

确认后 `outside` 集合仍在，原来的 `parent` 字段值无法通过 `apply` 恢复。沿用一次确认，外部引用不会额外阻断。`clear` 保护系统集合结构，不主动清理用户、权限或文件。单项失败后仍继续其他删除，请检查 `completed` 和 `failures`。

## 推荐工作流

```bash
pnpm dsk build
pnpm dsk validate
pnpm dsk plan
pnpm dsk apply --dry-run
pnpm dsk apply
pnpm dsk plan
```

最后一次 `plan` 应没有可执行差异。CI 通常使用：

```bash
pnpm dsk build --check
pnpm dsk --format json validate
```

全局参数示例：`pnpm dsk --format json validate`。

## Plan 分类

| 分类 | 含义 | Apply 行为 |
| --- | --- | --- |
| `create` | 目标资源不存在 | 执行 |
| `update` | 仅包含安全白名单差异 | 执行 |
| `unchanged` | 已声明属性一致 | 跳过 |
| `conflict` | 存在非白名单差异 | 阻断全部写入 |
| `dangerous` | 类型、约束、关系目标或删除策略等高风险差异 | 阻断全部写入 |

`meta.conditions` 属于字段安全更新白名单，Plan 展示条件数组差异；涉及隐藏时保存清空时附带后续数据影响提示。未声明时保留，`null` / `[]` 表示清空。

`resources apply` 支持 Translation Strings，按翻译键和语言认领、更新或显式删除。翻译操作的 `changes` 在文本和 JSON 报告中展示；失败结果包含 `completed`、`failure` 和后续 `notExecuted`，首项失败即停止，无整体事务回滚。`--dry-run` 只读，显式删除沿用 `--confirm-destructive`。用法见 [Translation Strings](./schema-dsl.md#translation-strings)。

## 退出码

| 退出码 | 含义 |
| --- | --- |
| `0` | 成功，且没有阻断差异 |
| `2` | DSL 构建、Manifest 或数据校验失败 |
| `3` | 存在 conflict/dangerous，或操作缺少危险确认 |
| `4` | 连接、读取不完整、执行或清理后验证失败，包括各命令抛出的 `CONNECTION_ERROR` |
| `5` | 配置或项目识别错误 |

Directus v12 的受限权限声明在 `resources apply`（含 dry-run）前检查许可；缺少能力或认证配置时不写入。`seed --plan` 中的 `__dsk_seed_plan__:` ID 是计划占位，不能作为实例 ID 使用。

JSON 输出只在 stdout 产生一个机器可读结果。Settings 和 Translations 的差异中，当前值或目标值任一侧含环境变量、已识别的敏感参数或嵌套凭证时，两侧都显示 `[REDACTED]`。实际写入仍按声明执行。
