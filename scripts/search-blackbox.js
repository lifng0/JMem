import {readFileSync} from 'node:fs'
import {searchFixture} from '../test/jme1-fixture.js'
import {internal} from '../src/store.js'

let json
if (process.argv[2]) json = readFileSync(process.argv[2], 'utf8')
else {
  json = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) json += chunk
}
const input = JSON.parse(json)
const cases = Array.isArray(input) ? input : [input]
const {db, call, fixture, cleanup} = await searchFixture()
try {
  const results = []
  for (const {tool, input} of cases) results.push({tool, ...await call(tool, input)})
  console.log(JSON.stringify({synthetic: true, fixture, results, state: db[internal].snapshot().memories}, null, 2))
} finally {
  cleanup()
}
