# 搜索契约

`memory_search` 必须提供 `分区`，可取「活跃」「历史」或「所有区」。`搜索范围` 和 `匹配词条` 可省略，合计至少有一项有效条件。`返回条数` 可省略，默认 5，默认上限 20，均可通过库配置调整。已填写的无效条件会报错。

```json
{
  "分区": "活跃",
  "搜索范围": {
    "来源会话": [
      "synthetic-a",
      "synthetic-b",
      "synthetic-c"
    ],
    "创建时间": [
      [
        "time:2026-11-01",
        "time:2026-12-01"
      ]
    ],
    "创建时工作目录": {
      "包含子目录": [
        "path:F:/Github/JMem"
      ]
    }
  },
  "匹配词条": {
    "场景": {
      "值": "项目讨论"
    },
    "沟通偏好": {
      "值": "先给判断再讲取舍",
      "权重": 2
    }
  },
  "返回条数": 5
}
```

- 活跃区优先检索，可并存多版本、冲突和未核验信息。历史保留有追溯价值的旧决策、过程及经历。记录的创建先后不决定分区或事实覆盖。
同一字段的列表任选一项，不同字段须同时满足。硬范围不参与评分。

| 系统范围字段 | 写法 |
| --- | --- |
| 记忆编号 | `["mem:1","mem:2"]` |
| 来源会话 | `["synthetic-a","synthetic-b","synthetic-c"]`，每项是已知会话标识 |
| 创建时间 | `[["time:2026-11-01","time:2026-11-02"]]`，可填多段 |
| 创建时工作目录 | `{"精确":["path:F:/Github/JMem"]}` 或 `{"包含子目录":["path:F:/Github/JMem"]}`，二选一。包含子目录也包含自身，按路径根及完整组件比较 |

开放内容条件用精确值列表，比如 `["项目讨论"]`。内容时间区间用 `{"时间段":[[下界,上界],...]}`。区间左闭右开、双端点严格递增，多段任选。日期端点按库时区当地日开始，具体时刻须带时区。日期级内容记录与查询区间相交即可命中。

系统匹配支持记忆编号、创建时间和创建时工作目录，按固定身份比较。匹配值可为单值或列表，权重为有限正数，省略时为 1。业务系统字段使用表中的中文键名，英文内部名及其他保留名由运行时拒绝。普通英文内容键仍可用。Schema 描述参数形状，运行时另外校验保留名、日期合法性与端点顺序。

## 直接使用核心库

将以下 ESM 示例从项目根目录运行。它用确定性模拟向量创建一条合成记录，再输出读取结果和待启用状态下的搜索结果。

```js
import {mkdtempSync, rmSync} from 'node:fs'
import {resolve} from 'node:path'
import {openMemory, fakeEmbedding} from './src/index.js'

const directory = mkdtempSync(resolve('.jmem-demo-'))
const memory = openMemory({directory, agentId: 'synthetic-agent', embedding: fakeEmbedding()})
try {
  const {id} = await memory.create({'场景': '项目讨论', '沟通偏好': '先给判断再讲取舍'})
  console.log(memory.read(id))
  console.log(await memory.search({
    '分区': '所有区', '搜索范围': {'记忆编号': [id]},
  })) // {results: []}
} finally {
  memory.close()
  rmSync(directory, {recursive: true})
}
```

`agentTools(memory)` 返回工具定义和 `run(input)`。创建工具接收 `{"内容":{...}}`，读取工具接收 `{"记忆编号":"mem:1"}`。使用 [黑盒命令](verification.md) 可查询预先在测试端启用的合成记录。
