# 搜索契约

`memory_search` 必须提供 `分区`，可取「活跃」「历史」或「所有区」。`搜索范围` 和 `匹配词条` 可省略，合计至少有一项有效条件。`返回条数` 可省略，默认 5，默认上限 20，均可通过库配置调整。已填写的无效条件会报错。

```json
{
  "分区": "活跃",
  "搜索范围": {"创建时间": {"in": [["time:2026-11-01", "time:2026-12-01"]]}},
  "匹配词条": {
    "场景": {"值": "项目讨论"},
    "沟通偏好": {"值": "先给判断再讲取舍", "权重": 2},
    "创建时工作目录": {"值": "path:F:/Github/JMem"}
  },
  "返回条数": 5
}
```

- 活跃区优先检索，可并存多版本、冲突和未核验信息。历史保留有追溯价值的旧决策、过程及经历。记录的创建先后不决定分区或事实覆盖。
- 范围条件全部同时满足。系统创建时间仅接受 `{"in":[[下界,上界],...]}`，各段含下界、不含上界，多段之间取并集。日期端点按库时区解释，时刻须带时区。其他可搜索系统字段用 `eq/in`，内容时间另支持 `range`。外层分区与范围内的系统分区取交集。
- 系统字段按固定身份比较，支持中文名和已有别名，例如「记忆编号」或 `id`、「创建时间」或 `created_at`、「创建时工作目录」或 `cwd`。同一条件表只可使用其中一个名称。这三个字段支持匹配。来源会话、启用状态、分区和呈现方式仅作硬范围。原文位置和好评率是保留字段，不能搜索。
- 其他键为开放内容键。已知系统字段的旧 `系统.` 前缀写法会报错，未知后缀继续作为开放内容键。匹配值可为单值或列表，权重为有限正数，省略时为 1。时间、路径、编号分别使用 `time:`、`path:`、`mem:`，例如 `path:F:/Synthetic`。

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
    '分区': '所有区', '搜索范围': {'记忆编号': {op: 'eq', '值': id}},
  })) // {results: []}
} finally {
  memory.close()
  rmSync(directory, {recursive: true})
}
```

`agentTools(memory)` 返回工具定义和 `run(input)`。创建工具接收 `{"内容":{...}}`，读取工具接收 `{"记忆编号":"mem:1"}`。使用 [黑盒命令](verification.md) 可查询预先在测试端启用的合成记录。
