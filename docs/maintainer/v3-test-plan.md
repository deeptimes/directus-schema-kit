# v3 测试计划

本文记录 v3 的本地验证和官方 d6s 跨环境矩阵。常规单元和集成回归见 [DSK 实现与验收](./development.md)。

## 1. 测试环境

### 本地矩阵

- 项目：`playground/`
- Directus 12.8.0 + SQLite，保留 12.7.0 的兼容性对照
- 命令：`pnpm dsk ...`
- 用途：Schema、资源、Seed、清理和本地安全边界；先 `build`、`validate`、`plan`，再 `apply`。
- 每轮重建一次性实例。不要在日常开发库上运行清理或破坏性测试。

### 跨环境矩阵

- dev 与 target 两个**一次性** Directus 实例，版本（含 patch）和数据库 vendor 完全一致。
- 建议 dev 使用 playground 的 8055，target 使用独立端口和独立 SQLite 文件；测试后销毁。
- `d6s profile add dev ...`、`d6s profile add target ...`；凭证只放本地环境变量或 credential store，不提交。
- 不使用 staging / production 地址或凭证。
- 每轮开始前重建 target，避免上一轮资源残留影响 `id_map` 和匹配结果。

### 建议的项目结构

- **不**把 `playground/` 拆成多个完整的 Directus 子项目。那会复制 package、lockfile、数据库和上传目录，维护成本高，也容易让测试和示例互相污染。
- 保持 `playground/` 单项目作为 dev；target 用**一次性第二实例**：独立 SQLite 文件、独立 uploads、端口 8056，测试后销毁。
- `playground/scripts/create-v3-copy.mjs`（`pnpm v3:copy`）按当前 playground 版本生成 `playground/.v3-runtime`，端口 8056，独立 DB / uploads / admin token。生成后执行 `pnpm install && pnpm bootstrap`，再用 `pnpm dev:v3` 启动。
- 如果以后需要长期稳定地同时跑 dev / staging / target，再考虑 `docker compose` 两个同版本 Directus 服务；不要用多个提交的子项目模拟环境。
- 场景隔离用 `dsk reset` 或临时项目副本；不要把多套 Directus 运行时提交进仓库。
- PostgreSQL 使用临时集群及独立 dev、target A、target B 数据库。采集目标时分开 project 目录，不覆盖来源文件。

官方 `@directus/cli` 单独固定版本。Directus 12.8.0 配 12.5.2，12.7.0 对照组配 12.5.1。

### 历史 12.7.0 本地副本示例（未提交）

- `playground/.v3-runtime`：Directus 12.7.0，端口 8056；`pnpm dev:v3` 启动。凭证见该目录 `.env`。
- `playground/.v3-target`：Directus 12.7.0，端口 8057；`pnpm start` 启动。用于 d6s 跨环境对比。
- `.v3-runtime` 必须在自身目录执行 `pnpm install`，确保 `@directus/schema` partial index 补丁生效；不要让 target 通过 node_modules symlink 重装，否则补丁可能被替换成未打补丁的包。测试脚本可重新执行 `pnpm install && pnpm bootstrap` 恢复。
- `playground/.v3-runtime/.settings-test`：settings / folders / translations / roles / policies / access / permissions / preset 的 DSK 测试项目，连接 8056；命令：
  ```bash
  node dist/cli.js --cwd playground/.v3-runtime/.settings-test build
  node dist/cli.js --cwd playground/.v3-runtime/.settings-test validate
  node dist/cli.js --cwd playground/.v3-runtime/.settings-test resources apply --dry-run
  node dist/cli.js --cwd playground/.v3-runtime/.settings-test resources apply
  ```

### 测试数据

- 在 `playground/dsk/resources/` 增加或使用最小 fixture：settings、translations、folders、presets、roles、policies、access、permissions。
- 角色 / 策略名称使用唯一前缀，例如 `V3-<场景>-<序号>`，避免和已有 playground 数据碰撞。
- 不写入真实隐私数据、token、密码或生产文件。

## 2. 本地资源矩阵

| 编号 | 资源 / 主题 | 场景 | 预期 |
| --- | --- | --- | --- |
| L-SET-1 | settings | 声明 `project_name`、`default_language`、`project_color` | 首次 apply 写入；只更新声明字段；未声明字段保持原值 |
| L-SET-2 | settings | 修改单个字段后再 apply | 只更新该字段；第二次 apply `unchanged` |
| L-SET-3 | settings | 环境本地 / 敏感字段（License、AI、存储、邮件、品牌图片） | 不进入 Manifest；不被 DSK 写入；reset 后仍保留 |
| L-FLD-1 | folders | 创建 media folder 根目录和子目录 | `name + parent + type` 正确；第二次 apply `unchanged` |
| L-FLD-2 | folders | 同名的 media folder 和 flow folder | `type` 参与匹配，不误认领、不冲突 |
| L-FLD-3 | folders | 重命名、移动父级 | 更新目标记录；不删除旧文件引用 |
| L-FLD-4 | folders | 删除带文件的 folder | 文件引用存在时阻断；无引用时需 `delete: true` + `--confirm-destructive` |
| L-PRE-1 | presets | global tabular preset：fields、widths、bookmark | 创建并回读；第二次 apply `unchanged` |
| L-PRE-2 | presets | role preset：绑定 role | role 引用解析正确；role 重命名后仍能匹配 |
| L-PRE-3 | presets | personal preset / user 维度 | 明确标记为环境本地；不进入跨环境发布范围 |
| L-TRA-1 | translations | 多语言 `key + language` | 新增、更新、空文字、Unicode 正确；第二次 apply `unchanged` |
| L-TRA-2 | translations | 超过 100 条分页 | 分页完整；不丢记录；重复执行收敛 |
| L-TRA-3 | translations | 显式删除 | 需确认；不存在时 `unchanged`；不删除共享翻译 |
| L-ROL-1 | roles | 创建、更新、重命名 | 稳定键认领；第二次 apply `unchanged` |
| L-ROL-2 | roles | 同名角色 | 匹配不唯一时冲突阻断 |
| L-POL-1 | policies | 创建、更新、重命名；`admin_access` | 写入正确；`admin_access: true` 在 Plan 中明确提示审查 |
| L-POL-2 | policies | Public policy | `systemRef('policies.public')` 只关联，不创建 / 删除系统 policy |
| L-ACC-1 | access | `role + policy + user: null` | 创建并回读；重复执行收敛 |
| L-ACC-2 | access | user-scoped access | 明确标记为环境本地；跨环境发布时排除或阻断 |
| L-PER-1 | permissions | `policy + collection + action`；fields、permissions、validation、presets | 创建、更新、回读正确；重复执行收敛 |
| L-PER-2 | permissions | 自定义权限规则许可未启用 | 在写入前报配置错误；不移除规则绕过 |
| L-SAFE-1 | 安全 | `localhost`、`10.x`、`192.168.x`、`.local` | 允许连接；`doctor` 显示命中规则 |
| L-SAFE-2 | 安全 | `172.x`、公网地址、`environment` 非 `development` | 在任何写入前拒绝；`doctor` / `plan` 同样拒绝 |
| L-MAN-1 | Manifest | 确定性 build、`build --check`、过期 Manifest | 字节级稳定；过期时执行层拒绝 |
| L-MAN-2 | Manifest | 日志和报告脱敏 | 不出现 token、密码、真实隐私数据 |

## 3. 跨环境 d6s 矩阵

| 编号 | 场景 | 命令 / 操作 | 预期 |
| --- | --- | --- | --- |
| C-SCOPE-1 | 只同步权限链，不动 Schema | `d6s sync pull --from dev --no-schema --roles` | 只更新 roles / policies / access / permissions 文件；Schema 文件不变 |
| C-SCOPE-2 | Schema 指定集合 + 权限链 | `d6s sync pull --from dev --collections pages,posts --roles` | 只覆盖指定集合的 Schema；配置范围按 `--roles` |
| C-SCOPE-3 | 排除 flows / operations | `d6s sync pull --from dev --no-flows` | flows / operations 不更新；folders 仍按默认同步 |
| C-SCOPE-4 | 同时排除 flows / folders | `d6s sync pull --from dev --no-flows --no-folders` | flows / operations / folders 都不更新；不因依赖被拒绝 |
| C-SCOPE-5 | project 配置固定范围 | `directus.config.json` 的 `resources` / `excludeResources` | 使用项目范围；命令行 flags 覆盖项目配置 |
| C-REL-1 | 首次 push | `diff` → `push --mode merge` | 只新增和更新；不删除目标记录 |
| C-REL-2 | 重复 push | 再次 `diff` → `push` | 报告无变化；不重复创建 |
| C-REL-3 | id_map | 首次 push 后检查 `directus/default/id_map.json` | 记录 source / target 映射；提交后后续 push 复用 |
| C-REL-4 | 目标已有同名记录 | 首次 push 遇到一个 / 多个匹配 | 一个匹配可直接映射；多个匹配要求人工选择，非交互拒绝 |
| C-REL-5 | 角色名契约 | dev 改名 → `diff` → `push` | diff 显示差异；push 让目标名称收敛到 dev |
| C-REL-6 | 目标侧改名 | 在 target 改 role name → `pull --from target` | 客户名称进入发布文件，造成源污染；验证这是 drift 而非自动映射 |
| C-REL-7 | mirror 门禁 | 非交互 `mirror` 未带 `--dangerously-allow-delete` | 在写入前拒绝 |
| C-REL-8 | 版本 / vendor 不一致 | 不同 patch 或不同 DB vendor | `diff` / `push` 阻断；`--allow-drift` 只作为显式例外 |
| C-REL-9 | 内容 / 用户边界 | d6s 默认 pull / push | 业务内容、文件内容、用户默认不同步；user grant 不删除目标已有授权 |
| C-REL-10 | 多目标 | 同一次 dev pull 依次推到空目标 A 和有同名角色的 B | 两组 URL 映射独立，重复 push 不产生重复记录，改名只影响对应目标 |
| C-REL-11 | 不完整权限 | 只读导出受限的权限夹具，保存 pull 报告和 data 清单 | 即使退出 0，SDK 也阻断 incomplete，不据此推断缺失 |
| C-REL-12 | 双向检查 | 在 A 加字段、文件夹或调整共享列宽，另存目标快照 | 对照 merge / mirror 和 SDK 的额外对象、路径及风险 |

## 4. 通过标准

- 本地矩阵每项在第二次执行时收敛为 `unchanged`，除非场景明确要求 create / update / delete。
- 跨环境矩阵不产生重复记录；`id_map.json` 提交后重复 push 稳定。
- 可预判的冲突在写入前阻断。执行中失败时停止后续写入，核对已完成项和登记，重试后收敛。危险删除有独立确认，日志和报告不含凭证。
- 测试证据记录命令、实例版本、数据库 vendor、预期和实际结果；失败项单独开 issue，不静默跳过。
- 只有本地矩阵和跨环境矩阵都通过，v3.0 的资源覆盖才算完成。

## 5. 验证结果

### V3.2-3 离线比较与官方 d6s

2026-12-27 使用 Node.js 26.13.1、Directus 12.8.0、PostgreSQL 18.7 和官方 `@directus/cli@12.5.2`，仅操作隔离测试实例。按上表执行 `d6s --no-interactive --json sync pull / diff / push`，保留每轮 JSON 供 SDK 回放。以下数量只描述本轮夹具。

| 验证项 | 实测结果 |
| --- | --- |
| 完整 playground | 12.8.0 + PostgreSQL 18.7、12.7.0 / 12.8.0 + SQLite 均完成 doctor、build --check、validate、Schema 预览与写入、Seed 计划与写入。二次计划分别为 131 项和 10 条 unchanged。原始 d6s 导出含 9 个集合（含 blog 分组）、95 个字段、27 条关系，SDK 全部一致 |
| 关系核对 | 在三套环境的隔离实例通过原生 API 追加 `directus_users.category` 指向 `blog_categories`，重新 pull 后报告 2 个额外对象，补充字段和关系后 133 项一致。对原始快照将 `blog_comments.parent` 的声明改为 `schema: null`，实际 CASCADE 外键被识别为高风险差异 |
| playground 权限边界 | 三套 Core 实例均未启用自定义规则。含 21 条 Permission 的原清单在预览、同步和认领前阻断，status 和完整 SDK 检查报告 CUSTOM_RULES_DISABLED。另用独立范围同步其余 7 类 14 条资源，二次无变化，SDK 核对 Schema 和这 14 条资源共 145 项一致。有许可的对照结果见[本轮发布前复验](#本轮发布前复验) |
| 分发夹具与采集 | PostgreSQL 生命周期回归通过。修正中间表主键 `is_unique` 误报，二次 plan 收敛。全量含 2 个集合、8 个字段、2 条关系、12 个 systemFields、8 类配置共 16 条。重复 pull 的 11 个 Schema 文件和 9 个配置文件逐字节相同 |
| 双目标和身份 | A 空库创建，B 复用已有同名角色。两组 `id_map` 分开，二次 diff 各 16 条 unchanged，重复 push 均 `applied: false`。离线比较含系统 alias 补充定义，两端各 23 个对象一致。B 改名后报 1 个身份冲突和 2 个无法解析的依赖 |
| 歧义和范围 | 重名文件夹使 diff 退出 0 且 `reconciliation.ambiguous = 1`，非交互 push 返回 STATE。C-SCOPE-1 至 5 验证资源选择、依赖及保留旧文件的行为。仅权限链 diff 有 10 条 unchanged。纯 Schema diff 的 `data: null` 被正确识别，SDK 核对 12 个对象。缺关系依赖的部分 Schema 阻断 |
| Studio 差异与删除 | 新增字段和文件夹时 merge 无变化，SDK 报 2 个 remote-only。共享列宽 32 → 171 定位到 `layout_options.tabular.widths.status`。mirror 未确认被拒，确认后仅删除测试字段及文件夹。目标的个人视图、直接授权、文章、文件和账号保留 |
| Public 授权 | 保留策略和声明的 Permission，通过 API 移除 A 的匿名 Access。SDK 报 1 个身份冲突，官方 diff 提示补回绑定。恢复后重新收敛 |
| 其他匿名授权 | 仅 dev 为另一策略新增匿名 Access，12.8.0 SQLite 两端访客访问文件夹分别返回 200 和 403。本地预检阻断，SDK 报 1 个身份冲突。PostgreSQL 验证仅目标新增时报 remote-only，双方显式声明后 24 项一致 |
| 预览范围 | PostgreSQL 具名来源项目 release 和独立采集项目 audit 核对 23 项一致。另一次 diff 的 changes 为 false，但跳过 1 个角色预设，SDK 在该范围内报告 RESOURCE_SKIPPED，补齐官方映射后收敛 |
| 权限不完整 | dev 和 B 各使用未绑定的合成历史策略构造 40 条权限，其中 31 条有字段限制。无自定义规则许可时，两端实际 pull 都退出 0、各导出 9 条并标记 `directus_permissions` incomplete。SDK 逐端阻断，未推导权限删除。即使确认删除，官方 mirror 仍拒绝写入 |
| 版本与数据库 | 真实 12.7.0 ↔ 12.8.0 的 PostgreSQL diff / push 双向 STATE，12.8.1 仅以修改独立快照版本号模拟 patch 差异。12.8.0 PostgreSQL → SQLite 的 diff 返回 STATE。SQLite 12.7.0 / 12.8.0 同版本各自 pull、push、二次 diff 和离线比较通过 |
| SQLite 旧项目接入 | 12.7.0 和 12.8.0 分别用未启用登记的旧配置初始化。同步和预览不生成登记，确认认领后 status 通过。删除匿名 Access 或开启 Public 的 app_access 时，status 和显式认领都阻断，登记文件逐字节不变。恢复后再次通过 |
| 受管预检 | 两版 SQLite 均以直接 ID 复测 Public。另给普通策略添加未声明的 Guest 绑定，声明开启管理员权限。预览、确认认领及实际同步均阻断，策略和登记未变化。解除绑定后可预览提权。字符串 `delete: 'false'` 在 build 阶段拒绝 |
| 受管删除与继承 | 两版 SQLite 均阻断级联删除，保留 2 条 Access 和 1 条 Permission。通过 `/policies/me/globals` 核实父级提权会使子角色获得管理员权限，Studio 已改和待写入的未覆盖继承均阻断。PostgreSQL 另验证停用用户和过期 Share 仍阻止删除角色，解除引用后可删除 |
| 授权中途失败 | 两版 SQLite 均验证未声明的中间角色改挂管理员后需复核。先提权再断开下游的方案零写入，先断开再模拟第二次 PATCH 失败时 Guest 无管理员权限，重试安全。已核对的管理员 Access 删除后再次预览无变更 |
| 匿名撤销和许可过滤 | 两版 SQLite 均阻断同批撤销匿名绑定和新增读权限。单独撤销失败、重试成功再新增权限，匿名请求始终为 403。对已存在但 API 隐藏的同键 Permission，旧模式预览和执行均拒绝，持久记录仍为 1 条 |
| 角色与用户混合绑定 | 两版 SQLite 都验证同角色其他用户获得授权。常规 `--roles` 导出 2 条，API 实际 3 条。对包含该绑定的输入，本地预检和 SDK 均阻断 |
| 文件夹反向引用 | 文件和流程都可跨目录类型引用。两版 SQLite 与 PostgreSQL 验证有关联时阻止删除，原引用保留，解除后允许删除 |
| 策略 IP | 12.7.0 / 12.8.0 的 PostgreSQL 实例验证数组、旧 CSV、空数组与 null。12.8.0 增加该策略后再推送到 A，二次 diff 为 17 条 unchanged，SDK 用新旧两种声明各核对 24 个对象 |
| 独立采集 | 两版 SQLite 的来源项目为 `default`，目标另用 `--project audit` 采集。二次 diff 各 15 条 unchanged，SDK 各 14 个对象一致 |

回归入口为 `test/d6s.test.ts`、`test/compare.test.ts`、`test/resource-match.test.ts`、`test/resources.test.ts`、`test/managed-*.test.ts` 和 `test/plan.test.ts`。两版 SQLite 都启用全部集成测试，覆盖旧项目认领、登记恢复、reset、分页翻译和条件索引。12.8.0 另执行 `pnpm check:release`。同 ID 指向不同策略、Public 重复、来源独有的断链和敏感键值对用合成快照或模拟 API 验证。官方跨实例矩阵独立执行。SDK 的范围和限制见[离线比较](../user/offline-comparison.md)。

### 本轮发布前复验

2026-12-27 重新创建隔离实例。下表按本轮夹具计数，前表的历史数据不累加。没有连接业务库。

| 范围 | 结果 |
| --- | --- |
| 自动化 | Node.js 22.23.0 单元测试 279 项通过。Directus 12.7.0 / 12.8.0 两套 SQLite 分别通过全部 291 项，均无跳过。12.8.0 执行 `pnpm check:release` 和 playground typecheck。PostgreSQL 18.7 的完整 provisioning 通过 |
| 完整 playground | 三套环境均完成 9 个集合、95 个字段、27 条关系的预览与写入，二次计划 131 项 Schema、10 条 Seed 无变化。Core 阻断含 21 条 Permission 的原声明。独立核对其余 14 条配置后共 145 项一致。额外系统字段和关系经补充后 133 项 Schema 一致 |
| 有许可的对照 | 三套环境各用独立实例确认 `custom_permission_rules_enabled`。原清单创建 34 条、更新 1 条，二次预览 35 条 unchanged。持久化及官方 pull 各 21 条 Permission，SDK 各 166 项一致。收窄已有读权限并新增匿名或角色绑定时，检查、确认认领、预览及实际执行均阻断，登记与绑定不变 |
| 会员 API | 三套环境访客可见 2 篇、会员 3 篇，均不可见草稿。校验评论和资料的归属及预设值。更改他人评论、伪造作者、修改状态或会员等级均返回 403。会员策略保持 `app_access: false` |
| 授权与登记 | 三套环境均阻止新增匿名 Access 与删除同策略旧 Permission 混批。业务记录、`directus_users.secondary_role` 引用角色时阻断删除，解除后通过。模拟服务已提交但响应丢失，只发送一次 POST，重读认领后无重复记录。旧项目缺省身份未命中个人资源 |
| 官方 d6s | 重新执行 C-SCOPE-1 至 5、C-REL-1 至 12。PostgreSQL 双目标各 17 条 unchanged，独立 `audit` 采集各 16 项一致。两版 SQLite 分别用 CLI 12.5.1 / 12.5.2，各 15 条 unchanged、14 项一致。只采集博客两个集合时缺少关系依赖，SDK 阻断 |
| 有许可的完整分发 | 使用 CLI 12.5.2 将完整博客快照推到空白 PostgreSQL 18.7 目标，二次 diff 为 `changes: false`，40 条 unchanged，重复 push 为 `applied: false`。向 SDK 提供两端实测许可后，166 项一致。权限中的文件夹 ID 均指向目标目录。DSK 复查 131 项 Schema 和 35 条配置均无变化。文章初始为空，独立执行 10 条 Seed 后再次通过会员 API 验证 |
| 导出边界 | 两端各 40 条合成历史权限仅导出 9 条，SDK 阻断，官方拒绝 mirror。三个实例的混合绑定夹具均有 4 条 Access，官方只导出 3 条。补入 API 实况后 SDK 阻断。真实 12.7.0 与 12.8.0、跨 vendor 的 diff / push 均拒绝，12.8.1 仅模拟快照版本号 |
| Studio 基础 | Playwright 在三套环境中编辑并回读文章。12.8.0 SQLite 验证 Markdown、Tags、Code、Toggle、分类、标签、封面、视频、图库上传及排序、关联下载、文件移动。临时补充 M2A 和 Translations，验证子项重开编辑、双语内容、动态必填、隐藏清空和翻译切换 |
| Studio 配置与权限 | 未声明的 `project_url` 经 Studio 修改后 Settings 预览仍 unchanged。PostgreSQL 目标验证同名文件与流程目录、Translation Strings、角色及其策略。V3 Editor 可读，创建和保存禁用，API 读 200、写 403。共享列宽 220 px，个人书签未导出。目标角色在 Studio 改名后 SDK 报身份冲突，官方 push 恢复原名，二次 diff 无变化 |
| 有许可的 Studio | 12.8.0 + PostgreSQL 18.7 给专用测试账号附加临时登录策略。验证仅本人草稿可见、编辑评论正文、创建评论与资料、状态和会员等级只读，回读作者及默认值。另用临时标签创建规则验证无效名称在 Studio 被拒且 API 返回 400，修正后创建成功。移除夹具后 35 条声明无变化 |

博客会员仅用于 API。将其直接用于 Studio 时，共享文章视图的封面需要 `directus_files.modified_on`，会员字段白名单没有此项，实测返回 FORBIDDEN。验收账号使用不含封面的个人视图检查文章过滤，未扩大原始权限。

### v3.0 / v3.1（2026-11-20）

- 本地 Directus 12.7.0 + SQLite：schema apply 131 ops / 二次 plan unchanged；seed 10 create / 二次 unchanged；settings PATCH 收敛；settings 的 `custom_css` / `module_bar` / theme overrides 已通过 DSL、Manifest 校验、API PATCH 和二次 dry-run unchanged；folders `files` / `flows` 同名创建并收敛；translations create / update / delete 收敛；roles / policies / access / permissions 简单链创建并收敛；presets 创建并收敛。
- `dsk bootstrap --dry-run` 和真实 `dsk bootstrap` 在 `.settings-test` 上完成 build / validate / apply Schema / resources apply，二次执行收敛；`init` 生成的默认 `directus_presets` 全局布局、`custom_css`、关闭 insights / 移除 docs link 的 `module_bar`、`hello` 中英文 translations 已通过 12.7.0 实例验证；folders 不作为默认项。
- 跨环境 `@directus/cli@12.5.1`：dev 8056 → target 8057，使用 `collections: v3_articles` + `roles` / `folders` / `presets` / `translations` / `settings` 完成 pull / diff / push；target schema 与配置创建成功；二次 diff 15 条 `unchanged`；`id_map.json` 生成；非交互 `mirror` 无 consent 被拒绝；target role name 直接修改后 diff 显示，push 恢复 dev 名称；mirror 推送实际删除了测试 folder，最终 diff 收敛。
- license 实例：`test/integration/directus.integration.test.ts` 自定义权限过滤 API 通过；`metadata.integration.test.ts` 的 >100 Translation Strings 和字段条件通过；`sqlite-indexes.integration.test.ts` 的 partial index / 空库 apply 通过；`cleanup.integration.test.ts` 的 clean/reset 临时实例通过。
- d6s 扩展：版本不匹配返回 `STATE` 并阻断；`--no-schema --roles` 只 pull access 链；`--collections v3_articles,blog_posts --roles` 会警告缺失 group / relation，不静默 push；`--no-folders` 单独使用、`--no-policies` 单独使用会被依赖规则拒绝，组合排除成功；mirror 实际删除测试 folder 后最终收敛。
- 当时未执行 Data Studio 自定义权限的视觉 / 交互验收。Flows / Dashboards 不在 v3.0 范围。

## 6. 人工验收（历史 12.7.0 示例）

- [ ] **Studio 基础**：打开 8056，确认 Directus 12.7.0；检查 blog collection / field / relation、Markdown / Tags / Code / Toggle、文件上传与 folder 选择；有字段条件时检查动态显示。
- [ ] **Settings**：Settings 页确认 project name、default language、color；在 Studio 改一个未声明的 settings 字段，再运行 `.settings-test resources apply --dry-run`，确认 DSK 不碰该字段、声明字段 unchanged。
- [ ] **Folders**：File Library 和 Flows 各有一个 `V3 Shared`，类型分别为 files / flows。重命名或移动后，旧配置按业务键预览为 create。已登记的项目应报告 drift 并阻断创建副本。
- [ ] **Bookmark**：打开 `v3_articles`，确认 `V3 Preset` tabular 视图的字段和宽度；创建一个 personal bookmark，确认它不会进入 d6s pull。
- [ ] **Translations**：在 Translation Strings 查看 `v3.hello`；如果字段使用了 `$t:v3.hello`，切换 zh-CN / en-US 检查显示。
- [ ] **简单权限**：创建用户并分配 `V3 Editor`，确认能读 `v3_articles`、不能写；管理员仍可管理。`V3 Editor Policy` 必须 `app_access: true` 才能登录 Studio；`Blog Member` 这类纯 API 角色保持 `app_access: false`。
- [ ] **d6s 目标**：打开 8057，确认 schema、settings、folders、translation、V3 Editor role / policy、preset；运行 `d6s sync diff --to target --json` 应为 `changes: false`；非交互 mirror 应被拒绝；在 Studio 改 target role name 后 diff 显示差异，push 恢复 dev 名称。
- [ ] **License 自定义权限**：在 `.v3-runtime/.env` 配置 `LICENSE_KEY` 并重启，使用带过滤、字段限制、validation、presets 的项目验证 Studio 实际行为。
- [ ] **硬保护抽查**：`dsk doctor` 对 8056 应 pass 并显示 `127.0.0.0/8`；临时把 `PUBLIC_URL` 改为 `http://8.8.8.8:8055`，`plan` 应在 HTTP 请求前失败；恢复后正常。

## 7. 待验收清单

- [x] 有 license 的 Directus 12.8.0 实例验证自定义权限过滤、字段限制、validation、presets 和 Studio 实际效果。
- [x] Directus 12.7.0 和 12.8.0 真实 SQLite 实例的 >100 条 Translation Strings 分页、更新和删除。
- [x] Data Studio 浏览器回归覆盖 Markdown / Tags / Code / Toggle、八类关系、文件上传、字段条件、settings、folders、书签和翻译切换。按环境区分的证据见[本轮发布前复验](#本轮发布前复验)。
- [x] d6s 扩展矩阵覆盖多集合、部分 Schema、mirror 实际删除、版本 / vendor 不一致、incomplete pull、多 target id_map。
- [x] Personal preset 在真实 d6s pull 中不出现，只作为环境本地资源。
- [x] 受管登记和 Studio drift 覆盖丢失、改名、身份冲突与 reset 后重建，不自动重命名。
- [ ] 首次接入实际生产环境的基线与审批由消费项目负责，DSK 测试仅使用隔离实例。
- [x] 平台默认初始化（v3.1）：settings `custom_css` / `module_bar`、global presets、默认 translations；项目覆盖、幂等、`reset` 后重建。
- [ ] Flows / Operations / Dashboards / Panels：v3.3 或独立设计，不在 v3.0 / v3.1 / v3.2。
- [ ] Users / 内容 / 文件数据同步：非目标；需要时独立设计。
- [x] `@directus/schema` 14.0.2 和 14.0.3 的 SQLite partial index 补丁均已验证。15.x 升级时另行复测。
- [x] `v3` 已合并到 `main`，合并记录见 [Roadmap](./roadmap.md#v30-已交付300)。

## 8. 建议的记录方式

- API 层优先使用自动化 integration test。Studio 的文件夹、书签、settings、翻译和权限体验应在实际浏览器中操作并回读。
- 命令输出使用 `dsk --format json` / `d6s --json` 保存为证据；文件放在临时目录，不提交真实 token。
- 每轮结束记录：Directus 版本、DB vendor、DSK 版本、d6s 版本、playground 提交、通过 / 失败项。
