import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { createUser, InputError, setPassword } from './auth/users.js'
import { loadConfig } from './config.js'
import { openDb } from './db/index.js'

async function askPassword(): Promise<string> {
  let muted = false
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) process.stderr.write(chunk)
      done()
    },
  })
  const rl = createInterface({ input: process.stdin, output, terminal: process.stdin.isTTY })
  const answer = rl.question('Password (at least 10 characters, hidden while typing): ')
  muted = true
  const password = await answer
  rl.close()
  process.stderr.write('\n')
  return password
}

const [command, username = ''] = process.argv.slice(2)
if (!username || !['create-admin', 'reset-password'].includes(command ?? '')) {
  console.error('Usage: cli create-admin <username>\n       cli reset-password <username>')
  process.exit(1)
}

const db = openDb(loadConfig().dataDir)
try {
  if (command === 'create-admin') {
    const user = await createUser(db, username, await askPassword(), true)
    console.log(`Created the admin account "${user.username}"`)
  } else {
    const user = db.prepare('SELECT id FROM users WHERE username = ?').get(username.toLowerCase()) as
      | { id: number }
      | undefined
    if (!user) throw new InputError('There is no account with that username')
    await setPassword(db, user.id, await askPassword())
    console.log('Password changed')
  }
} catch (err) {
  console.error(err instanceof InputError ? err.message : err)
  process.exitCode = 1
} finally {
  db.close()
}
