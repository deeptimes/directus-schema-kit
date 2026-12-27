# 用户与 AI 文档入口

DSK 3.2.1 要求 Node.js 26+ 和 Directus `>=12.8.0 <13` 正式版。当前仅验证 Directus 12.8.0。首次安装或升级请先核对[兼容性](./compatibility.md)。

正式业务模型以 `dsk/` 声明为准。只在 Studio 创建的模型视为临时资源，清理重建本地开发环境时可能丢失，需保留的改动先回写 DSL。开发与生产凭据分离，消费项目负责跨环境同步和发布，DSK 只离线比较 d6s 导出文件。

清理前先看 [`clean`、`clear` 和 `reset` 的删除范围](./cli-reference.md#开发环境清理)。尤其注意 `clear` 还会删除未声明集合中指向清理目标的关系字段及其数据。

## 建议阅读顺序

1. [架构](./architecture.md)：DSK 的定位、分层、状态流、资源分类和跨环境边界。
2. [Schema DSL](./schema-dsl.md)：collection、field、relation 和系统资源的公开 API。
3. [CLI 参考](./cli-reference.md)：参数、Plan 分类、退出码和 JSON 输出。
4. [Manifest 格式 V1](./manifest.md)：生成格式、源码摘要和关系展开约束。
5. [兼容性](./compatibility.md)：认证环境、字段类型和关系支持范围。
6. [配合 Directus 开发](./directus-development.md)：本地变更、系统资源、数据初始化和发布边界。
7. [离线比较 d6s 快照](./offline-comparison.md) 介绍检查范围、补充声明和报告。
8. [开发规则](./development-rules.md)：命名、AI 编写约束和安全边界。
9. [更新记录](./changelog.md)：版本变更与待发布内容。

## 业务项目内的入口

在业务项目中执行 `dsk init` 后，项目内会生成：

- `dsk/docs/README.md`：项目内文档索引；
- `dsk/docs/ai-guide.md`：短版 AI 规则和命令入口，指向本目录的完整文档。

项目内文档是静态模板，不会由代码动态生成；安装包升级后，完整参考以 `node_modules/@deeptimes/directus-schema-kit/docs/` 为准。
