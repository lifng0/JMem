# 离线验证

使用 Node.js 24.22.1 实测。项目无需安装依赖。

| 命令 | 覆盖与最近实测 |
| --- | --- |
| `npm test` | 22 通过，真实 API 冒烟固定跳过 1 项。覆盖 SQLite、检索、迁移及提示词一致性 |
| `npm run acceptance` | 9 通过。覆盖手算评分、真实工具入口、时间区间和旧库升级 |
| `npm run prompts` | 生成当前 [提示词全文](../prompt-review.md) |
| `npm run evidence --silent` | 输出合成前后快照、差异及候选轨迹 |
| `npm run independent-probes` | 与提交的合成基准比较，包含 51 条截断反例和补算诊断 |
| `npm run search-blackbox --silent -- evidence/jme1-blackbox-cases.json` | 用真实工具入口执行合成案例并输出证据 |

黑盒也可通过 stdin 接收一个 `{"tool":"memory_search","input":{...}}` 对象或对象数组。它支持 `memory_create`、`memory_read`、`memory_search`，每次用新合成库，同批案例顺序执行。输出含固定种子、原始工具响应、结构化结果和测试专用状态。示例输入仅包含合成数据。

每路候选的 50 条上限可漏掉完整精排最优项。向量补算失败会保留待补状态，当前缺少逐次失败分类。离线结果只覆盖核心与工具调用。真实 API、DSH、Windows、agent 自主行为和长期稳定性尚未验证，dreaming 和反馈尚未实现。
