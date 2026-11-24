# JMem

JMem 是面向 agent 的本地记忆核心。它将开放词条和检索索引保存在按 agent 隔离的 SQLite 库中，提供创建、按编号读取和结构化搜索。核心采用 JavaScript ESM，离线验证使用固定合成数据与可复现的模拟向量。

## 运行

使用支持 `node:sqlite` 和 `node --test --test-isolation=none` 的 Node.js 24 或更高版本。已在 Node.js 24.22.1 上实测。项目没有第三方依赖，无需 `npm install`。

```sh
npm test
npm run acceptance
npm run search-blackbox --silent -- evidence/jme1-blackbox-cases.json
```

创建会立即持久化并返回编号。新条目待启用，可以按编号读取，普通搜索只遍历已启用条目。项目目前提供核心库和工具定义，生产启用流程及 DSH 宿主接入尚未实现。

- [接口与可运行示例](docs/search-contract.md)
- [存储、检索和旧库迁移](docs/architecture.md)
- [验证命令与边界](docs/verification.md)
- [运行时提示词全文](prompt-review.md)
