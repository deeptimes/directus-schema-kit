# Directus Schema Kit 项目开发指南与 AI 规则

本文件由 `dsk init` 从安装包复制到 `dsk/docs`，供项目开发者与 Codex / AI 查阅常用命令、执行边界和 Schema 编写规则。可以按项目需要修改；完整参考以安装包内的用户文档为准。

## 开始前必须阅读

1. 当前项目的 `AGENTS.md` 与 `dsk/docs/README.md`。
2. 当前项目的 `dsk/README.md`。
3. 当前项目已有的 `dsk/schemas/`、`dsk/resources/` 和 `dsk/seeds/`。
4. 安装包内的 `node_modules/@deeptimes/directus-schema-kit/docs/user/README.md`，以及 Schema DSL、Manifest 和 CLI 参考。

## 使用原则

1. **正式模型以代码为准。** `dsk/` 声明是正式业务数据模型的唯一来源。只在 Data Studio 创建的模型视为临时资源，需要保留的改动先回写 DSL。
2. **本地开发环境可清理重建。** 临时模型和数据可能被删除。普通 `apply` 不自动删除未声明资源。执行清理前先预览并确认。
3. **开发与生产隔离。** 开发实例不得使用生产凭据。消费项目调用 d6s 执行跨环境同步，DSK 只离线比较导出文件。存在差异、检查不完整或执行失败时停止发布，由开发者处理。

## CLI 快速参考

DSK 3.2.1 要求 Node.js 26+ 和 Directus `>=12.8.0 <13` 正式版。在 Directus 项目根目录执行。连接实例需配置开发实例的 `PUBLIC_URL` 和管理员的 `ADMIN_TOKEN`。

| 命令 | 用途与写入行为 |
| --- | --- |
| `pnpm dsk init [--dry-run]` | 创建缺失的工作区文件；保留已有文件；dry-run 不写入 |
| `pnpm dsk doctor` | 检查项目识别、配置和环境变量 |
| `pnpm dsk build [--check]` | 根据源码生成 Manifest；check 仅检查是否最新 |
| `pnpm dsk validate` | 离线检查定义、Manifest 新鲜度和 Seed |
| `pnpm dsk plan` | 只读比较代码声明与实例，查看待创建、更新和冲突项 |
| `pnpm dsk status` | 只读检查本地 Schema、资源漂移和受管登记 |
| `pnpm dsk bootstrap [--dry-run]` | 首次本地初始化：build、validate、apply Schema、resources apply；不执行 seed，不连接生产 |
| `pnpm dsk apply [--dry-run]` | 应用安全的结构创建／更新；dry-run 只预览；conflict/dangerous 全量阻断 |
| `pnpm dsk seed [path] [--dry-run] [--plan]` | 默认写入基础数据；dry-run 仅离线校验，plan 连接实例预览；两者互斥 |
| `pnpm dsk resources apply [--dry-run] [--confirm-destructive]` | 同步 settings、目录、角色、策略、授权、权限、预设和翻译；显式 delete 还需 confirm-destructive |
| `pnpm dsk clean [--dry-run] [--confirm] [--admin-user <id>]` | 清空全部自定义集合记录，保留结构、用户、权限和文件 |
| `pnpm dsk reset [--dry-run] [--confirm] [--admin-user <id>]` | 完整清理业务环境，包括旧集合、普通用户、业务权限和上传文件 |
| `pnpm dsk clear [--dry-run] [--confirm]` | 删除声明的自定义集合及数据，也会删除其他自定义集合指向它们的关系字段 |

Manifest 是 `build` 根据代码生成的执行清单，不需要手工维护。`clean`／`reset` 会检查实例中的全部自定义集合，包括已经从代码中移除的旧集合。

日常修改后先运行 `build` → `validate` → `plan`，审查后再 `apply`。基础数据与系统资源分别通过 seed 和 resources 命令处理，不会随 Schema apply 自动执行。

全局参数放在子命令前，例如 `pnpm dsk --cwd /path/to/project --format json plan`；可用 `--config <path>` 指定项目配置文件。任意命令可加 `--help` 查看参数。

### 清理前须知

```bash
pnpm dsk clean --dry-run   # 预览清空业务记录
pnpm dsk clear --dry-run   # 核对声明集合和外部关系字段
pnpm dsk reset --dry-run   # 预览完整清理，包含实际上传文件
pnpm dsk reset             # 展示计划后确认，默认拒绝
```

- `safety.environment` 必须显式为 `development`；在线命令默认只允许 loopback、`10/8`、`192.168/16` 和 `.local`，`172.16/12` 与公网默认拒绝，其他私网地址需在 `safety.allowedHosts` 显式加入。
- 先核对文本计划提示的目标实例和实际 `PUBLIC_URL`。私网地址也可能指向生产实例。`clear` 单独列出未声明集合中指向清理目标的外部关系字段。确认后将删除这些字段及其数据，保留未声明集合。
- 真实清理须交互输入 `y` 或显式指定 `--confirm`。`--dry-run` 与 `--confirm` 互斥。JSON／非交互模式未确认时仅返回计划。
- `clean` 和 `reset` 保留 Settings、初始管理员及其授权链、系统 Public policy、License 和运行配置。通过 `ADMIN_EMAIL` 或 `--admin-user <id>` 指定初始管理员，当前认证管理员始终保留。未指定时应使用初始管理员的 `ADMIN_TOKEN`。
- `clean` 和 `reset` 遇到保护对象引用待删项，或无法完整预检引用、权限等信息时会阻断。确认后会重读计划，执行首项失败即停止并报告已完成项。
- `reset` 遇到已配置的 deployment 会阻断。它通过 Files API 删除已登记的上传文件及实际存储，无法检查未登记的孤立文件。
- `clear` 记录单项失败后继续其他删除。清理不保证事务回滚，失败时核对已完成项和实际状态。`safety.clearEnabled: false` 禁用清理。

完整参数、退出码、JSON 契约和限制见安装包内的 [CLI 参考](../../node_modules/@deeptimes/directus-schema-kit/docs/user/cli-reference.md)；包文档入口位于 `../../node_modules/@deeptimes/directus-schema-kit/docs/user/README.md`。

## 必须遵守

- 只从 `@deeptimes/directus-schema-kit` 导入公开 API。
- 不手写、不编辑 `dsk/generated/manifest.json`。
- 文件名只用于组织源码，不代表 Directus namespace。
- collection 名在整个项目中全局唯一。
- 一个 collection 只能在一个文件中完整定义。
- 关系优先使用 `relation.*` blueprint。
- `field.audit()` 在 `fields` 数组中必须写作 `...field.audit()`。
- `plan`、`apply` 和 `clear` 始终基于完整 Manifest，不按文件局部执行。
- 普通 `apply` 不做删除、字段类型迁移、collection 重命名或存量数据迁移。

## 命名约定

- collection 和 field 使用小写 `snake_case`。
- 业务 collection 默认使用复数名，例如 `articles`、`products`。
- 业务 collection 禁止使用 `directus_` 前缀。
- 主键使用 `id`。
- 内容状态字段使用 `status`。
- 手动排序字段使用 `sort`。
- 审计字段使用 `...field.audit()`。
- 业务时间字段使用 `date_` 前缀。
- 用户关系字段使用 `user_` 前缀。
- 布尔字段使用 `is_` 前缀。

## 集合可见性与呈现层级

创建或修改 collection 时，必须根据实际维护方式、集合名称和业务归属，显式检查可见性与层级，不留到创建后在 Data Studio 中手动拖拽整理。

### 后端维护的集合隐藏

- 已知由后端服务负责 CRUD，且无需人工在 Data Studio 中填写、查看或管理的 collection，必须设置集合级 `meta.hidden: true`，例如内部认证挑战、任务执行记录或技术关联数据。
- 不能仅因集合由后端写入就隐藏；仍需人工查看、审核或管理的集合应保持可见。用途不明确时，先结合业务需求和已有实现判断，不凭名称直接隐藏。
- 隐藏只控制 Data Studio 的呈现，不代替 API 权限控制，也不改变集合的数据关系。
- 当前 `collection()` 没有 `hidden` 参数；应在源码中对其返回的定义设置 `meta.hidden`，不得发明参数或手改 Manifest。例如：

```ts
const authChallenges = collection({ name: 'auth_challenges', label: '认证挑战' })
authChallenges.meta.hidden = true
```

### 按业务归属设置层级

- 根据集合名识别主集合与附属集合，兼顾单复数形式和业务含义。明确属于同一业务且已有主集合时，附属集合必须通过 `collection({ group: '主集合名', ... })` 归入其下一层，对应 Directus 的 `meta.group`。
- 例如 `blog_tags` 归入 `blogs`；`article_categories`、`article_contexts` 归入 `articles`；`chart_houses`、`chart_positions` 归入 `charts`；`profile_tags`、`profile_tag_links` 归入 `profiles`。
- 名称是判断线索，业务归属优先；独立业务集合或跨模块共享集合不应仅因前缀相似而强行嵌套。多个候选父集合时，结合用途确定直接归属，不能确定时再确认。
- 父集合必须存在于完整 Schema 中；不得引用自身或形成循环，也不要仅为匹配名称创建无业务需要的集合或额外的 `collectionGroup()`。
- 层级只组织 Data Studio 的集合导航，不表示数据库外键、数据从属关系或 namespace，也不改变 collection 的全局名称。
- 可见性与层级分别判断：人工维护的附属集合仍可见；隐藏的附属集合仍应设置正确归属。自动 junction 沿用 blueprint 默认的隐藏和来源集合分组，不覆盖为按名称猜测的分组。

```ts
const blogs = collection({ name: 'blogs', label: '博客' })
const blogTags = collection({ name: 'blog_tags', label: '博客标签', group: 'blogs' })
```

## 禁止

- 发明 DSK 未公开的 helper、字段类型或导入路径。
- 把 Directus interface/display/special 当成数据库类型。
- 声明或修改 `directus_*` 系统 collection。
- 用 `created_at`、`updated_at`、`created_by`、`updated_by` 替代 Directus 标准审计字段。
- 用 JSON 数组保存文件 ID 或多用户 ID。
- 硬编码 Directus role、policy、user 等系统资源 UUID。
- 声明 Flow、Operation、Dashboard、Panel，当前版本不支持。

## Directus 兼容与开发边界

- 当前仅验证 Directus 12.8.0（PostgreSQL 18.7 / SQLite）。官方 d6s 推荐固定 `@directus/cli@12.5.2`。详见[兼容性](../../node_modules/@deeptimes/directus-schema-kit/docs/user/compatibility.md)。
- DSK 通过 Directus API 工作；连接配置使用项目环境中的 `PUBLIC_URL`、`ADMIN_TOKEN`，仅用于本地或私网开发实例。
- v12 自定义权限过滤、字段限制、validation 和 presets 依赖 `custom_permission_rules_enabled`。资源同步（包括 dry-run）会检查实际服务许可；未启用或查询失败时停止，不得删除规则绕过限制。
- 无自定义规则的全字段 permission 应明确声明 `fields: ['*']`；不要把缺省 fields 当作不受许可限制。
- 自定义系统资源使用稳定 key 与 `ref()`；Public permission 使用 `systemRef('policies.public')`，不重复创建内置 Public policy。
- `field.boolean()` / `field.toggle()` 默认生成 `special: ['cast-boolean']`，保证 SQLite API 返回布尔值。已有字段若因此出现 dangerous，需审查并独立变更，不能自动绕过 Plan。
- `dateTime` 表示不带时区的日期时间，Seed 使用 `YYYY-MM-DDTHH:mm:ss`；跨时区绝对时间使用 timestamp。
- Seed 使用自然键和稳定业务键引用；计划可引用更早出现的新增项。`__dsk_seed_plan__:` 只是计划内占位 ID，不写入源码或当作真实 ID。
- 升级 Directus 时先备份，再由 Directus bootstrap 执行系统迁移；不使用 DSK clear 代替版本迁移。
- resources apply 删除必须显式声明 `delete: true` 并提供 `--confirm-destructive`；clear 先审查完整范围，再交互确认或显式 `--confirm`，永远保护系统集合结构。
- `clean --dry-run` 预览清空全部自定义集合记录；`reset --dry-run` 预览完整清理，包含旧集合、普通用户、业务权限和实际上传文件。
- 凭证、secret 和真实隐私数据不进入源码、Manifest、Seed 或报告；敏感定义使用 `env()` 引用。
- settings 使用 `settings({...})`，允许受控 scalar 字段（project name、descriptor、url、color、default language / appearance / theme）、`custom_css`、`module_bar` 和 theme overrides；不要声明 License、AI、存储、邮件、品牌图片等敏感字段。`module_bar` 的 module 项需要 `type/id/enabled`，link 项还需要 `name/icon/url`。
- folders 的稳定键是 `name + parent + type`；文件库用 `files`，流程库用 `flows`，省略 type 时按 files 处理。
- presets 的稳定键是 `collection + bookmark + role + user`；同 collection 需要不同 bookmark；user 非 null 的个人 preset 只在本环境维护，不进入跨环境发布。
- roles / policies 的 name 必须唯一；access 必须引用 policy；permissions 的 action 只能是 read / create / update / delete / share；admin_access: true 会在资源计划中标记审查原因。

## 修改后检查

```bash
pnpm dsk build
pnpm dsk validate
pnpm dsk plan
```

涉及系统资源时先运行 `pnpm dsk resources apply --dry-run`；涉及 Seed 时先运行 `pnpm dsk seed --plan`。只有任务明确授权目标实例写入，并完成计划审查后，才执行真实 apply、resources apply、seed、clear、clean 或 reset。Schema apply 失败后先核对部分结果并重新 plan，不假设有事务回滚。
