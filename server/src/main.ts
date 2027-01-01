import { createApp } from './app.js'
import { loadConfig } from './config.js'
import { exiftool } from './media/metadata.js'

const config = loadConfig()
const { server } = await createApp(config)
await server.listen({ host: config.host, port: config.port })
console.log(`Self Transfer is running on http://${config.host}:${config.port}`)

let closing = false
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    if (closing) return
    closing = true
    await server.close()
    await exiftool.end()
    process.exit(0)
  })
}
