import path from 'node:path'

export interface Config {
  host: string
  port: number
  libraryDir: string
  importDir: string
  dataDir: string
  webDir: string | null
  /** Public address, such as https://pc.tailnet.ts.net. HTTPS turns on Secure cookies. */
  publicOrigin: string | null
  maxUploadBytes: number
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const publicOrigin = env.PUBLIC_ORIGIN ? new URL(env.PUBLIC_ORIGIN).origin : null
  return {
    host: env.HOST || '127.0.0.1',
    port: Number(env.PORT || 3000),
    libraryDir: path.resolve(env.LIBRARY_DIR || '.dev-data/library'),
    importDir: path.resolve(env.IMPORT_DIR || '.dev-data/import'),
    dataDir: path.resolve(env.DATA_DIR || '.dev-data/data'),
    webDir: env.WEB_DIR ? path.resolve(env.WEB_DIR) : null,
    publicOrigin,
    maxUploadBytes: Number(env.MAX_UPLOAD_GB || 200) * 1024 ** 3,
  }
}
