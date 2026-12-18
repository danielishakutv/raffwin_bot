/**
 * Player passwords (spec 1.2): argon2id, the same as admin passwords
 * (admin/session.ts). users.password_hash must start with $argon2id$ (CHECK
 * users_password, migration 0028).
 *
 * verifyPlayerPassword on an account without a password still runs one hash,
 * against DUMMY, so "no such account" and "wrong password" take the same time
 * (LOGIN_FAILED says neither).
 */
import { hash as argonHash, verify as argonVerify } from '@node-rs/argon2'

/** argon2id with the library's defaults (its default algorithm is argon2id), as admin passwords */
export function hashPlayerPassword(password: string): Promise<string> {
  return argonHash(password)
}

let dummy: Promise<string> | null = null
function dummyHash(): Promise<string> {
  dummy ??= hashPlayerPassword('raffwin-timing-equaliser')
  return dummy
}

export async function verifyPlayerPassword(hash: string | null, password: string): Promise<boolean> {
  if (!hash) {
    await argonVerify(await dummyHash(), password).catch((error: unknown) => {
      throw new Error('argon2 verify of the timing hash failed', { cause: error })
    })
    return false
  }
  try {
    return await argonVerify(hash, password)
  } catch (error) {
    // A stored value that is not an argon2 hash cannot match; the CHECK constraint makes this unreachable
    if (error instanceof Error) return false
    throw error
  }
}
