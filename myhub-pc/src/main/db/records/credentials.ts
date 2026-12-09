import type { SqlDatabase } from '../driver'

/** `credential` 表只存 `safeStorage` 密文，明文密码不落库（§2.3 / §5.8） */
export function getCipher(db: SqlDatabase, connectionID: string): string | null {
  const row = db
    .prepare('SELECT cipherText FROM credential WHERE connectionID = ?')
    .get<{ cipherText: string }>(connectionID)
  return row?.cipherText ?? null
}

export function setCipher(db: SqlDatabase, connectionID: string, cipherText: string): void {
  db.prepare(
    `INSERT INTO credential (connectionID, cipherText, updatedAt) VALUES (?, ?, ?)
     ON CONFLICT(connectionID) DO UPDATE SET cipherText = excluded.cipherText, updatedAt = excluded.updatedAt`
  ).run(connectionID, cipherText, Date.now())
}

export function deleteCipher(db: SqlDatabase, connectionID: string): void {
  db.prepare('DELETE FROM credential WHERE connectionID = ?').run(connectionID)
}

export function hasCredential(db: SqlDatabase, connectionID: string): boolean {
  const row = db
    .prepare('SELECT 1 AS found FROM credential WHERE connectionID = ?')
    .get<{ found: number }>(connectionID)
  return Boolean(row)
}
