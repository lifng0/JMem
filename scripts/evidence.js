import {isDeepStrictEqual} from 'node:util'
import {scenario} from '../test/fixtures.js'
import {internal} from '../src/store.js'

const {db, baseline, cleanup, input} = await scenario()
try {
  const after = db[internal].snapshot()
  const keys = {memories: 'id', entries: 'entry_id'}
  const difference = Object.fromEntries(Object.entries(keys).map(([table, key]) => {
    const before = new Map(baseline[table].map(row => [row[key], row]))
    return [table, {
      added: after[table].filter(row => !before.has(row[key])),
      changed: after[table].filter(row => before.has(row[key]) && !isDeepStrictEqual(row, before.get(row[key])))
        .map(row => ({before: before.get(row[key]), after: row})),
    }]
  }))
  const {results, trace} = await db.search(input, {trace: true})
  const cutoff = 2
  const fullTop = trace.fullRanking.slice(0, cutoff).map(row => row.id)
  console.log(JSON.stringify({
    synthetic: true, baseline, after, difference, input, results, trace,
    comparison: {cutoff, fullTop, missedInUnion: fullTop.filter(id => !trace.union.includes(id))},
  }, null, 2))
} finally {
  cleanup()
}
