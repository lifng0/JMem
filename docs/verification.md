# 离线验证

使用 Node.js 24.22.1 实测。项目无需安装依赖。

| 命令 | 覆盖与最近实测 |
| --- | --- |
| `npm test` | 30 通过，真实 API 冒烟固定跳过 1 项。覆盖 SQLite、检索、迁移、提示词一致性及 schema 结构基线 |
| `npm run acceptance` | 11 通过。覆盖手算评分、真实工具入口、时间区间和旧库升级 |
| `npm run prompts` | 生成当前 [提示词全文](../prompt-review.md) |
| `npm run evidence --silent` | 输出合成前后快照、差异及候选轨迹 |
| `npm run independent-probes` | 与提交的合成基准比较，包含 51 条截断反例和补算诊断 |
| `npm run search-blackbox --silent -- evidence/jme1-blackbox-cases.json` | 用真实工具入口执行合成案例并输出证据 |

黑盒也可通过 stdin 接收一个 `{"tool":"memory_search","input":{...}}` 对象或对象数组。它支持 `memory_create`、`memory_read`、`memory_search`，每次用新合成库，同批案例顺序执行。输出含固定种子、原始工具响应、结构化结果和测试专用状态。示例输入仅包含合成数据。

固定合成库使用 Asia/Shanghai 时区，下表日期均为当地零点。前 11 个编号由测试端固定，新增记录从 `mem:12` 开始。

| 编号 | 日期（2026） | 分区 | 来源会话 | 工作目录 |
| --- | --- | --- | --- | --- |
| mem:1 | 11-01 | 活跃 | synthetic-a | F:/Github/JMem |
| mem:2 | 11-02 | 活跃 | synthetic-b | F:/Other |
| mem:3 | 11-03 | 活跃 | synthetic-c | F:/Github/JMem/notes |
| mem:4 | 11-04 | 活跃 | 未记录 | 未记录 |
| mem:5 | 11-01 | 历史 | synthetic-a | F:/Github/JMem |
| mem:6 | 11-01 | 活跃（待启用） | synthetic-b | F:/Github/JMem |
| mem:7 | 12-01 | 活跃 | synthetic-c | F:/Github/JMem |
| mem:8 | 12-02 | 活跃 | synthetic-a | F:/Foo |
| mem:9 | 12-03 | 活跃 | synthetic-b | F:/Foo/child/deep |
| mem:10 | 12-04 | 活跃 | synthetic-c | F:/Foobar |
| mem:11 | 12-05 | 活跃 | 未记录 | G:/Foo |

每路候选的 50 条上限可漏掉完整精排最优项。向量补算失败会保留待补状态，当前缺少逐次失败分类。真实 API、常规 CLI profile 的真实服务配置、Windows、agent 自主行为和长期稳定性尚未验证，dreaming 和反馈尚未实现。

## 官方 DSH 受控验收

用 Node.js 24.22.3 启动 `scripts/dsh-blackbox.js`，第一个参数是隔离安装的官方 DSH 0.2.3-alpha.2 的 `node_modules`，第二个是合成 JSON 场景文件。可复制 `evidence/t171-host-cases.json` 调整 `steps` 与脚本模型回复。输出包含官方宿主事件、装配后的 provider 请求、SQLite 快照和维护状态。该脚本使用临时库与显式脚本 provider，生产插件入口没有此 fallback。

验收覆盖两次成功压缩、常驻替换与重新呈现、原生调用来源、受控工具检索、可见去重、故障补办。正常自动压缩在请求前处理。晚路由压缩和 overflow 原步重试在 provider 前明确拒绝。常驻预算使用宿主估算，未验证对实际模型 token 的准确度。

追加回归用 16 条持续向量失败和第 17 条就绪的合成库验证维护轮转。第二次前台维护启用第 17 条。首次维护后立即关闭宿主 agent 并重开同库，也能在下一次前台维护启用。关联待补与关系向量待补各有独立持久游标。

官方 CLI 也实跑了独立自定义 profile，显式挂载无费用 provider 和合成库，提交一条合成消息并检查装配的四个工具及原生创建结果。常规 profile 的真实配置未验证。

### 固定向量检索

沿用上述隔离运行环境，执行并检查原始输出。

```sh
/path/to/node-v24.22.3/bin/node scripts/dsh-blackbox.js \
  /path/to/isolated/node_modules evidence/t171-fixed-retrieval.json > fixed-retrieval.json
node scripts/dsh-fixed-retrieval-check.js fixed-retrieval.json
```

黑盒场景可选填 `embeddingVectors`，每个键映射到 8 个有限数值，启用 `synthetic-dsh-fixed-8`。已配置的文本在查询和文档中用同一向量，未配置的文本仍走合成散列。默认场景无需此参数，文档和查询散列不保证相同文本向量接近。

固定用例在两个真实 checkpoint 后只按场景匹配，验证实际工具返回 `mem:2`、得分 1.000，完整 provider 请求中只有检索之后出现答案。调用由脚本指定，覆盖装配、SQLite 和向量路径。
