import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'

const {embeddingModel, errors, events, requests, states} = JSON.parse(readFileSync(process.argv[2] ?? 0, 'utf8'))
assert.equal(embeddingModel, 'synthetic-dsh-fixed-8')
assert.deepEqual(errors, [])
assert.equal(states.filter(state => state.detail?.shadowedSeqs?.length).length, 2)

const calls = events.filter(event => event.type === 'tool/call' && event.data.name === 'memory_search')
assert.equal(calls.length, 1)
const [call] = calls
assert.deepEqual(JSON.parse(call.data.arguments), {
  分区: '活跃', 匹配词条: {场景: {值: '合成新仓库'}}, 返回条数: 1,
})
const result = events.find(event => event.type === 'tool/result' && event.sourceEventSeqs?.includes(call.seq))
assert.ok(result && !result.data.message.isError)
const [{text}] = result.data.message.content
assert.match(text, /^mem:2\n相关分 1\.000$/mu)
assert.match(text, /新版绿色/u)

const main = requests.filter(request => !request.purpose)
const postIndex = main.findIndex(request => request.messages.at(-1)?.toolCallId === call.data.callId)
assert.ok(postIndex > 0)
const pre = main[postIndex - 1]
assert.ok((pre.system || pre.messages.some(message => message.role === 'system')) && pre.tools.some(tool => tool.name === 'memory_search'))
assert.doesNotMatch(JSON.stringify(pre), /新版绿色/u)
assert.match(JSON.stringify(main[postIndex]), /新版绿色/u)
console.log('两次 checkpoint 后，无 ID 匹配返回 mem:2，得分 1.000；完整请求仅在搜索后出现答案')
