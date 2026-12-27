# DSK 工作区

DSK 3.2.1 要求 Node.js 26+ 和 Directus `>=12.8.0 <13` 正式版，当前仅验证 12.8.0。`dsk build` 会执行本目录中可信的 TypeScript DSL 并生成 JSON Manifest。

## 使用原则

1. 正式业务数据模型的唯一来源是 `dsk/` 中的代码声明。只在 Data Studio 创建的模型视为临时资源，需要保留的改动先回写 DSL。
2. 本地开发环境允许清理和重建。普通 `apply` 不自动删除未声明资源。清理前先用 `--dry-run` 核对实例和删除范围。
3. 开发与生产凭据分离。在线命令仅用于本地或私网开发实例。消费项目负责调用 d6s 和决定发布，DSK 只离线比较导出文件。

`clean` 清空全部自定义集合记录。`clear` 删除声明的自定义集合及数据，也会删除未声明集合中指向它们的关系字段及其数据。`reset` 还会清理未声明集合、普通用户、业务权限和上传文件。真实清理须确认，详见[清理前须知](./docs/ai-guide.md#清理前须知)。

## 工作区内容

Schema 文件位于 `schemas/`，按业务组织源码；文件不会形成 Directus 命名空间，collection 名必须全局唯一。常用写法：

```ts
import { collection, field } from '@deeptimes/directus-schema-kit'

export default collection({
  name: 'articles',
  label: '文章',
  fields: [field.string('title', { label: '标题', required: true })],
})
```

系统资源按类型放在 `resources/`。定义中的敏感值必须使用 `env('VARIABLE_NAME')`，不得写入源码。

- `config.json`：项目路径、安全和校验配置。
- `docs/README.md`：项目内文档索引。
- `docs/ai-guide.md`：给开发者 / Codex / AI 的 Schema 与命令规则入口。
- `seeds/`：严格 JSON seed，每个文件必须包含 `schemaVersion`。
- `generated/manifest.json`：由 `dsk build` 生成，禁止手工修改。

用 `pnpm dsk status` 检查 Schema 与资源差异。新工作区默认启用本地受管登记，旧项目可先执行 `pnpm dsk resources adopt --dry-run` 预览。请勿提交 `.managed-state.json`。

完整用户文档和 CLI 参考随安装包维护，入口是 `../node_modules/@deeptimes/directus-schema-kit/docs/user/README.md`。`plan/apply` 仅消费 JSON Manifest，不执行 TypeScript DSL。
