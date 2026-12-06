# JMem

JMem 是面向 agent 的本地记忆核心。它将开放词条和检索索引保存在按 agent 隔离的 SQLite 库中，提供创建、按编号读取和结构化搜索。核心采用 JavaScript ESM，离线验证使用固定合成数据与可复现的模拟向量。

## 运行

使用支持 `node:sqlite` 和 `node --test --test-isolation=none` 的 Node.js 24 或更高版本。已在 Node.js 24.22.1 上实测。项目没有第三方依赖，无需 `npm install`。

```sh
npm test
npm run acceptance
npm run search-blackbox --silent -- evidence/jme1-blackbox-cases.json
```

创建会立即持久化并返回编号。新条目待启用，可以按编号读取，普通搜索只遍历已启用条目。单独使用核心库时，启用由宿主负责。DSH 插件在确认相关内容退出可见上下文后安排关联整理与启用，并支持闲置或下次会话补办。

- [接口与可运行示例](docs/search-contract.md)
- [存储、检索和旧库迁移](docs/architecture.md)
- [验证命令与边界](docs/verification.md)
- [运行时提示词全文](prompt-review.md)

## DSH 插件

插件使用官方 DSH 0.2.3-alpha.2，Linux 受控验收使用 Node.js 24.22.3。该发行版要求 Node.js `^24.22.3 || >=26.13.1`。宿主依赖由 DSH 提供，核心库仍可单独运行。

在已有官方 DSH Cordis 宿主中，从会话所属的专用宿主作用域加载插件。下例将该作用域用于一个稳定的 agent，数据库会在会话间复用。多 agent 应配置不同命名空间，不使用临时会话 ID 作为长期标识。

```js
import * as jmem from './src/dsh-plugin.js'

ctx.plugin({
  name: jmem.name,
  inject: jmem.inject,
  apply(scope) {
    jmem.apply(scope, {
      directory: './jmem-data',
      namespace: () => 'project-assistant',
      residentBudget: 1000,
      waitMs: 4000,
    })
  },
})
```

主模型和摘要模型通过 DSH 标准 provider/model 配置选择。关联整理默认沿用当步路由，也可用 `associationRoute: {provider, model}` 指定宿主已注册路由。用宿主的秘密注入渠道为 JMem 设置 `JMEM_DASHSCOPE_API_KEY`。缺少向量配置时插件明确拒绝启动。常驻默认空，显式测试清单只在受控入口使用。启用与常驻资格分别维护。

Dreaming 使用独立空闲计时器，在对话恢复后继续后台维护。可通过 `dreaming` 配置 `idleMs`（默认 600000 毫秒）、`maxMs`（90000 毫秒）、`maxTokens`（每轮 48000，计入输入与输出）、`batchSize`（8 条）、`recentMs`（7 天）和 `minBad`（1 条近期差评）。默认沿用对话模型路由，也可用 `dreaming.route: {provider, model}` 指定路由。常驻继续使用顶层 `residentBudget`。

单 agent 的官方 CLI profile 可在 `$DSH_HOME/profiles/<profile>/cordis.patch.yml` 中向已有 profile 添加以下条目。包装模块把配置中的字符串转换为插件所需的命名空间函数，多 agent 路由仍用上面的程序化入口。

```yaml
- insert:
    - id: jmem
      name: "file:///absolute/path/to/JMem/src/dsh-profile.js"
      config:
        directory: "/absolute/path/to/jmem-data"
        agentNamespace: project-assistant
```

配置获授权的宿主路由和向量凭据后，使用 `dsh --profile <profile> <该 profile 的应用参数>` 启动。请检查启动诊断和工具注册。若缺少向量配置，JMem 不会激活，官方 CLI 仍可能继续运行其余 profile。

在已经隔离安装官方发行版的环境中，可运行以下无费用验收。命令启动官方组件组成的宿主，使用显式脚本 provider 和临时合成库。

```sh
/path/to/node-v24.22.3/bin/node scripts/dsh-blackbox.js /path/to/isolated/node_modules evidence/t171-host-cases.json
```

后续真实验收需单独授权主模型轮次、压缩摘要、关联整理和 embedding，分别记录次数、输入输出 token 或向量条目数、超时和重试。当前验收使用受控输出，覆盖上下文装配和检索链路，未测模型自主行为、真实服务、常规 CLI profile 的真实服务配置、Windows 或长期稳定性。
