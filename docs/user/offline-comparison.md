# 离线比较 d6s 快照

`readD6sSnapshot()` 读取一次官方 Environment Sync 导出，`compareSnapshot()` 把目标实况与本地声明做双向检查。适用于发布前审查和发布后复核。两者都不连接 Directus、不执行 DSL、不加载环境变量、不调用 d6s，也不更新本地受管登记。

例如，目标端单独增加 `articles.studio_only` 时，`merge` 预览可能仍为 `changes: false`。SDK 会列出 `remote-only` 并阻断，保留目标对象。报告不能直接交给 `executeApply()`。

## 最小接入

1. 在受信任的项目中运行 `dsk build --check` 和 `dsk validate`。示例按默认 `dsk/config.json` 布局读取并复查 Manifest V1 和源码摘要。
2. 由发布器在**独立空目录**中运行官方 CLI，选择完整 Schema 和所需资源，例如 `d6s --no-interactive --json sync pull --from target --roles --folders --presets --translations --settings`。确保命令成功，把 stdout 原始 JSON 保存为同一工作目录下的 `pull.json`。每次采集单独存放，保护原始文件，切勿复用 dev 发布目录。
3. 从 DSK 包根入口调用。以下示例从业务项目根目录运行，采集目录为 `evidence/target`，d6s project 为 `default`。

```ts
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { compareSnapshot, readD6sSnapshot, readValidatedManifest } from '@deeptimes/directus-schema-kit'

const json = async (file: string) => JSON.parse(await readFile(file, 'utf8'))
const manifest = await readValidatedManifest({
  config: await json('dsk/config.json'),
  configDirectory: path.resolve('dsk'),
  projectRoot: path.resolve('.'),
})
const remote = await readD6sSnapshot({
  directory: 'evidence/target/directus/default',
  pullReport: await json('evidence/target/pull.json'),
  metadata: { cliVersion: '12.5.2' },
})
const report = compareSnapshot({
  manifest, remote,
  expected: { directus: '12.8.0', vendor: 'postgres' },
})
if (report.reportVersion !== 1 || report.complete !== true || report.blocked !== false) {
  console.error(report.diagnostics, report.issues)
  throw new Error('请核对采集范围和差异')
}
```

采集失败、输入无效或 SDK 抛错时也应停止。检查通过仅代表**所选范围**与声明一致。调用方仍需核实目标身份、采集时效、官方预览及其他发布条件。

## 输入与范围

- `directory` 指向包含 `schema/` 和 `data/` 的 project 目录。按本轮 `pullReport`、两份 `metadata.json`、文件清单、计数和引用交叉校验。重复提供的表名、字段名和外键目标须一致，关系引用的中间表字段必须存在。旧文件不扩大范围。缺报告只能诊断，不能证明本轮已采集。
- Directus 服务端要求 12.x 稳定版，最低 12.8.0。任一端明确给出不受支持的版本时，即使只比较资源也会阻断。纯资源导出若缺少版本，调用方须另行核实实例。
- 建议传入实际的 `metadata.cliVersion`。官方 CLI 与服务端分别编号。当前使用 CLI 12.5.2，读取器仍识别 12.5.1 的导出格式。任一端提供其他版本时，读取文件和直接比较 JSON 快照都会报告 `UNSUPPORTED_FORMAT`，无法确认一致。
- `pullReport.source` 与配置清单来源冲突时，整份快照都不可用。官方只提供本轮配置记录总数，报告列出的任一文件无法计数时，所有配置检查都会阻断，纯 Schema 检查仍可继续。能核对总数时，`incomplete` 只影响相应类型及其依赖项。
- `metadata.projectId` 是调用方独立核实的 Directus 实例标识，与 d6s 的 project 名称不同。可通过 `expected` 指定目标 `projectId`、`directus`（含 patch）和 `vendor`。自定义权限规则要求每份参与比较的快照独立提供 `metadata.customPermissionRulesEnabled: true` 的实测证明。不得根据行数或预览结果猜测许可。
- 默认检查完整 Schema 和 `folders`、`roles`、`policies`、`access`、`permissions`、`presets`、`translations`，即使本地没有对应声明。Settings 只检查声明的受控属性。忽略内置默认对象和个人 Preset / Access，仍检查 Public 权限、额外授权、共享视图和系统集合的项目扩展。
- `scope.schema` 可设为 `'all'`、非空集合名数组或 `false`。显式选择的集合在声明和目标中都不存在时会报告 `SCOPE_MISMATCH`。两端的 Permission 和共享 Preset 引用范围内不存在的业务集合时标为 `unknown`，包括仅在 dev 出现的记录。关闭或缩小 Schema 检查后，不推断范围外的集合缺失。
- `scope.resources` 是精确清单，与 `excludeResources` 互斥。仅检查 Schema 用 `{ resources: [] }`。仅检查权限链用 `{ schema: false, resources: ['roles', 'policies', 'access', 'permissions'] }`。不能同时关闭所有检查。实际检查和排除项见 `report.scope`。
- 纯资源检查允许一端跳过 Schema。两端都有版本和 vendor 时仍校验一致性。若设置 `expected.directus` 或 `expected.vendor`，目标必须有本轮范围、文件、引用和计数均通过校验的 Schema，残缺导出的文件头不能作为证明。
- `source: { snapshot, idMap? }` 可附 dev 实测快照和官方完整 `id_map.json` 解析结果。先核实声明，再用 dev 补充未声明属性。dev 独有对象不会成为声明。按来源和目标 URL 选择映射，各集合内的映射必须一对一，包括历史 ID。映射与业务键矛盾时停止匹配。首次接入可省略映射，无法仅凭名称判断是否发生过替换。
- `diffReport` 可附官方 `sync diff --json` 原始对象。`diff.project` 对照来源发布项目，目标采集项目可另取名称。缺少来源项目时按目标项目核对。实例 URL 和 `expected.projectId` 独立核对。
- 预览会检查 `schemaSkipped`、`incomplete` 和 `reconciliation.ambiguous`。CLI 12.5.x 的 `data: null` 只适用于纯 Schema 检查，`data.skipped` 表示跳过了无法解析角色的 Preset，仅阻断该类型。预览不能替代目标快照。调用方另行审查 `changes` 和范围外的官方变更。

## 比较规则

声明过的 JSON 属性检查完整内容，包括多出的键。对象键顺序无关，数组保序。未声明属性不推导删除。无 dev 时仅复核非空的字段说明、条件、校验、选项、关系反向字段、共享视图过滤和非默认授权等。提供 dev 后还可检查排序等默认属性和 `systemFields` 的 `is_indexed` 标记。Settings 始终只检查声明项。

跨环境优先使用 `ref()` 和 `systemRef('policies.public')`。直接写 ID 时，有 dev 快照就会核对关联对象的业务键及可用映射。即使目标缺失，dev 与声明不符也会报告 `unknown`。保留项不能引用待删资源。关联项都声明删除且两端均已删除时，重复检查可通过。

默认沿完整父链检查角色继承的管理员权限。只有 dev 存在的未声明授权属性会指出来源和字段，即使目标对象缺失也会阻断。实际引用 Public 时，核对两端默认策略、唯一的默认匿名 Access 和官方映射。其他策略上的匿名绑定（`role` 与 `user` 同为 `null`）也需要声明。未声明时，来源端报 `identity-conflict`，目标端报 `remote-only`。显式排除 Access 会跳过绑定检查。

**授权覆盖限制**。仅指定用户且明确 `role: null` 的 Access 属于个人授权。缺少 `role` 时无法排除角色授权，检查范围包含 Access 时阻断。若同时指定 `role` 和 `user`，绑定会影响角色成员，SDK 看到这类记录时以 `identity-conflict` 阻断并隐藏用户标识。实测官方 12.5.1 和 12.5.2 的常规 `--roles` 导出均可能忽略它，且不标记 incomplete。发布方需独立核实两端 Access 清单，不能凭导出一致推断所有用户的实际权限一致。

项目原生步骤维护的对象或属性通过 `supplements` 传入。支持 `collections`、`fields`、`relations`、`resources`，按原身份合并并重新校验。只能补充缺失的属性或重复相同值，不能覆盖已有声明或深层拼接已声明的 JSON。已有资源的删除意图和业务键保持不变，包括省略的默认值。例如不能给同一 DSL key 的全局 Preset 补入 `user` 或 `role`。

集合声明的 `schema` 仅支持实体表 `{}` 或分组 `null`。新增集合省略时默认为实体表。d6s 会省略分组的 `schema`。仅当 `meta.collection` 与集合名一致，且 `fields`、`systemFields` 和 `relations` 都是空数组时，读取器才将省略的值识别为分组。

关系省略 `schema` 时不推断外键是否存在。显式 `null` 表示无外键，`{}` 表示必须有外键，还可声明 `on_delete` 和 `on_update`。可在 `supplements` 中同时补充系统集合上的业务字段及其出向关系，例如 `directus_users.team` 指向 `teams`。这只适用于离线比较，本地 Schema 写入规则保持不变。Schema 或资源声明包含未解析的 `env()` 时，即使两端占位符相同也不能判定一致。

例如 `members.user_owner` 指向 `directus_users`，反向 alias 由项目原生步骤维护。`field.m2o()` 构建时默认生成 `one_field: null`，这是明确声明，与下方的 `'member'` 冲突。先在 DSL 中将该属性设为 `undefined`，重新 build 后确认 Manifest JSON 已省略该键。

```ts
const owner = field.m2o('user_owner', { collection: 'directus_users' })
Object.assign(owner.relation!.meta!, { one_field: undefined })
// 将 owner 放入 members 的 fields 数组
```

再把以下声明传给离线检查。

```ts
const supplements = {
  fields: [{
    collection: 'directus_users', field: 'member', type: 'alias' as const,
    meta: { special: ['o2m'], interface: 'list-o2m' }, source: 'native.ts',
  }],
  relations: [{
    collection: 'members', field: 'user_owner',
    meta: { one_field: 'member' }, source: 'native.ts',
  }],
}
const checked = compareSnapshot({ manifest, remote, supplements })
```

## 如何读报告

先核对调用是否成功、报告版本和实际范围，再按下表判定。仅第一种结果可作为所选范围一致的证据。

| 结果 | 判定 |
| --- | --- |
| 已确认一致 | 有效 V1 报告，`complete === true` 且 `blocked === false` |
| 已确认存在差异 | 检查完整且 `blocked === true`，按 `issues` 处理差异 |
| 证据不足 | `complete === false`。即使已有部分确定的差异，也不能断言其余对象一致 |
| 输入错误或执行失败 | 采集命令失败、SDK 抛错或未取得可识别的有效报告。检查输入和错误后重试 |

文件错误也可能由读取器记录为阻断诊断。必须把快照传给 `compareSnapshot()` 核对所选范围，不能仅判断读取是否返回对象或差异数是否为零。发布决策、备份、回滚和人工处理由消费项目负责。

| 字段 | 含义 |
| --- | --- |
| `complete` | 是否有足够证据完成本次范围的检查。未采集、读不全、歧义或无法解析时为 false，仍可展示其他范围已确认的差异 |
| `blocked` | 检查不完整或有待处理差异时为 true。即使 `issues` 为空也必须判断 |
| `manifestDigest` | 原 Manifest 的[入口文件摘要](./manifest.md#新鲜度检查)，不涵盖补充定义和间接导入 |
| `summary` / `issues` | 按对象和状态计数，按属性路径展开。状态为 `changed`、`local-only`、`remote-only`、`identity-conflict`、`ambiguous` 或 `unknown` |
| `basis` | 差异依据为 `declared`、`supplement`、`source` 或 `implicit`。如 `['layout_options', 'tabular', 'widths', 'status']` 定位共享列表列宽 |
| `local` / `remote` | 值包装区分 `value`（含显式 null）、`missing`、`undeclared`、`unknown` 和 `redacted`。请求头、Cookie、`passphrase`、`private_key`、`accessKey` 等敏感路径保留位置并隐藏值。任一端的 `key` 或 `name` 标明敏感参数时，两端同级 `value` 及其子项一并隐藏，包括 Translation 的顶层值 |
| `diagnostics` | 采集、版本、范围或引用问题及其阻断标记。空数组表示已采集零行，资源缺失或标记 incomplete 时不得据此推断删除 |

环境变量和资源引用使用单键标记。普通 JSON 中的 `$ref` 或 `$system` 不会遮住同级属性里的 `env()`。参数名中的空格、URL 方括号及其编码形式也参与敏感值识别，例如 `API Key`、`auth[password]` 和 `api_key%5B%5D`。原始导出仍需妥善保管。

这是两方检查。`local-only` 和 `remote-only` 仅描述当前两边是否存在。历史归因、发布基线、PostgreSQL 物理索引、个人直接授权、业务内容与 Seed 都不在覆盖范围。发布和恢复仍由项目负责，见[环境与发布](./directus-development.md#环境与发布)。
