import type { Connection, ConnectionConfig, ConnectionType } from '@shared/types'
import type { SqlDatabase } from '../driver'

interface ConnectionRow {
  id: string
  name: string
  type: string
  configJSON: string
  mountPoint: string
  enabled: number
  createdAt: number
}

function parseConfig(raw: string): ConnectionConfig {
  try {
    return JSON.parse(raw) as ConnectionConfig
  } catch {
    return { path: '' } as ConnectionConfig
  }
}

function toConnection(row: ConnectionRow): Connection {
  return {
    id: row.id,
    name: row.name,
    type: row.type as ConnectionType,
    mountPoint: row.mountPoint,
    enabled: row.enabled === 1,
    config: parseConfig(row.configJSON),
    createdAt: row.createdAt
  }
}

export function listConnections(db: SqlDatabase): Connection[] {
  const rows = db.prepare('SELECT * FROM connection ORDER BY createdAt ASC').all<ConnectionRow>()
  return rows.map(toConnection)
}

export function getConnection(db: SqlDatabase, id: string): Connection | null {
  const row = db.prepare('SELECT * FROM connection WHERE id = ?').get<ConnectionRow>(id)
  return row ? toConnection(row) : null
}

export function insertConnection(db: SqlDatabase, connection: Connection): void {
  db.prepare(
    `INSERT INTO connection (id, name, type, configJSON, mountPoint, enabled, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    connection.id,
    connection.name,
    connection.type,
    JSON.stringify(connection.config),
    connection.mountPoint,
    connection.enabled ? 1 : 0,
    connection.createdAt
  )
}

export function updateConnection(db: SqlDatabase, connection: Connection): void {
  db.prepare(
    `UPDATE connection SET name = ?, type = ?, configJSON = ?, mountPoint = ?, enabled = ? WHERE id = ?`
  ).run(
    connection.name,
    connection.type,
    JSON.stringify(connection.config),
    connection.mountPoint,
    connection.enabled ? 1 : 0,
    connection.id
  )
}

export function deleteConnection(db: SqlDatabase, id: string): void {
  db.prepare('DELETE FROM connection WHERE id = ?').run(id)
}

export function setConnectionEnabled(db: SqlDatabase, id: string, enabled: boolean): void {
  db.prepare('UPDATE connection SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id)
}

export function findMountPointOwner(
  db: SqlDatabase,
  mountPoint: string,
  excludeId?: string
): string | null {
  const row = excludeId
    ? db
        .prepare('SELECT id FROM connection WHERE mountPoint = ? AND id <> ?')
        .get<{ id: string }>(mountPoint, excludeId)
    : db.prepare('SELECT id FROM connection WHERE mountPoint = ?').get<{ id: string }>(mountPoint)
  return row?.id ?? null
}
