import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import type { Db } from '../db/index.js'
import { isReservedName, toFolderName } from '../library/names.js'

export interface User {
  id: number
  username: string
  isAdmin: boolean
}

export class InputError extends Error {}

const SESSION_MS = 30 * 24 * 3600 * 1000
const COST = { N: 2 ** 16, r: 8, p: 1, maxmem: 128 * 1024 * 1024 }

const derive = (password: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) =>
    scrypt(password.normalize('NFKC'), salt, 32, COST, (err, key) => (err ? reject(err) : resolve(key))),
  )

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  return `${salt.toString('base64')}:${(await derive(password, salt)).toString('base64')}`
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt = '', key = ''] = stored.split(':')
  return timingSafeEqual(await derive(password, Buffer.from(salt, 'base64')), Buffer.from(key, 'base64'))
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
// Verified when the username is unknown, so both cases take the same time.
const dummyHash = `${Buffer.alloc(16).toString('base64')}:${Buffer.alloc(32).toString('base64')}`

export function checkPassword(password: unknown): string {
  if (typeof password !== 'string' || password.length < 10 || password.length > 200) {
    throw new InputError('Use a password of 10 to 200 characters')
  }
  return password
}

export async function createUser(db: Db, usernameInput: unknown, password: unknown, isAdmin: boolean): Promise<User> {
  const username = String(usernameInput ?? '').trim().toLowerCase()
  // The username is also a Windows folder name.
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(username) || isReservedName(username)) {
    throw new InputError('Use 1 to 32 letters, numbers, dashes or underscores for the username')
  }
  const hash = await hashPassword(checkPassword(password))
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) {
    throw new InputError('That username is already taken')
  }
  const { lastInsertRowid } = db
    .prepare('INSERT INTO users (username, password_hash, is_admin, created_at) VALUES (?, ?, ?, ?)')
    .run(username, hash, isAdmin ? 1 : 0, Date.now())
  return { id: Number(lastInsertRowid), username, isAdmin }
}

/** Changing a password signs the user out everywhere. */
export async function setPassword(db: Db, userId: number, password: unknown): Promise<void> {
  const hash = await hashPassword(checkPassword(password))
  db.transaction(() => {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, userId)
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId)
  })()
}

export async function authenticate(db: Db, username: string, password: string): Promise<User | null> {
  const row = db
    .prepare('SELECT id, username, is_admin, password_hash FROM users WHERE username = ?')
    .get(username) as { id: number; username: string; is_admin: number; password_hash: string } | undefined
  const ok = await verifyPassword(password, row?.password_hash ?? dummyHash)
  return ok && row ? { id: row.id, username: row.username, isAdmin: !!row.is_admin } : null
}

export function createSession(db: Db, userId: number): { token: string; maxAge: number } {
  const token = randomBytes(32).toString('base64url')
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now())
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(sha256(token), userId, Date.now() + SESSION_MS)
  return { token, maxAge: SESSION_MS / 1000 }
}

export function sessionUser(db: Db, token: string | undefined): User | null {
  if (!token) return null
  const row = db
    .prepare(
      `SELECT u.id, u.username, u.is_admin FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?`,
    )
    .get(sha256(token), Date.now()) as { id: number; username: string; is_admin: number } | undefined
  return row ? { id: row.id, username: row.username, isAdmin: !!row.is_admin } : null
}

export function endSession(db: Db, token: string | undefined): void {
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token))
}

export interface Device {
  id: number
  name: string
  folder: string
}

export function listDevices(db: Db, userId: number): Device[] {
  return db.prepare('SELECT id, name, folder FROM devices WHERE user_id = ? ORDER BY id').all(userId) as Device[]
}

/** Names that map to the same folder are the same device, so USB and web imports line up. */
export function findOrCreateDevice(db: Db, userId: number, nameInput: unknown): Device {
  const name = String(nameInput ?? '').trim().slice(0, 60)
  const folder = toFolderName(name)
  if (!folder) throw new InputError('Enter a device name with letters or numbers')
  db.prepare('INSERT OR IGNORE INTO devices (user_id, name, folder) VALUES (?, ?, ?)').run(userId, name, folder)
  return db.prepare('SELECT id, name, folder FROM devices WHERE user_id = ? AND folder = ?').get(userId, folder) as Device
}
