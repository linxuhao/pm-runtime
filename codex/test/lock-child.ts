// One of several processes appending to one session at once (adapter.spec.ts, the lock test):
//   node --import <resolver> lock-child.ts <dir> <session> <name> <count>
import { withSession } from '../adapter/session'

const [dir, sid, name, count] = process.argv.slice(2) as [string, string, string, string]
for (let i = 0; i < Number(count); i += 1) {
  await withSession(dir, sid, async s => {
    await s.store.log({ at: new Date().toISOString(), kind: 'note', text: `${name}-${i}` })
    s.state.nudges.push(`${name}-${i}`)
  }, { journal: { compactBytes: 4096 } })
}
