import fs from 'node:fs/promises'
import { startApp, tempConfig } from '../server/test/helpers.js'

// Runs as its own process, because Playwright's loader cannot import the server.
const config = await tempConfig({ WEB_DIR: 'dist/web' })
const app = await startApp(config)
console.log(JSON.stringify({ base: app.base, dataDir: config.dataDir }))

process.on('SIGTERM', async () => {
  await app.close()
  await fs.rm(config.root, { recursive: true })
  process.exit(0)
})
