// Run on the service that owns the original SQLite disk. Keep the writer lock
// until that service has been switched to the imported database.
const fs = require('node:fs')
const path = require('node:path')
const Sqlite = require('better-sqlite3')

const identifier = (name) => `"${name.replaceAll('"', '""')}"`
const tableNames = `SELECT name FROM sqlite_schema WHERE type = 'table' AND (name NOT LIKE 'sqlite_%' OR name = 'sqlite_sequence') ORDER BY name`

function literal(value) {
  if (value === null) return 'NULL'
  if (typeof value === 'bigint') return String(value)
  if (typeof value === 'number') {
    if (value === Infinity) return '9e999'
    if (value === -Infinity) return '-9e999'
    return Number.isInteger(value) ? `${value.toExponential()}` : String(value)
  }
  if (Buffer.isBuffer(value)) return `X'${value.toString('hex')}'`
  return `CAST(X'${Buffer.from(value, 'utf8').toString('hex')}' AS TEXT)`
}

async function main() {
  const sourcePath = process.argv[2]
  const endpoint = process.argv[3]?.replace(/^libsql:/, 'https:')
  const seconds = Number(process.argv[4] ?? 180)
  const token = fs.readFileSync(0, 'utf8').trim()
  if (!sourcePath || !endpoint || !token || !Number.isFinite(seconds) || seconds < 0) {
    throw new Error('Supply a source path, database URL, hold duration, and token on stdin')
  }

  let baton = null
  async function pipeline(...requests) {
    const res = await fetch(new URL('/v3/pipeline', endpoint), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ baton, requests }),
    })
    if (!res.ok) throw new Error(`Database API returned HTTP ${res.status}`)
    const body = await res.json()
    baton = body.baton
    if (body.results.length !== requests.length || body.results.some((entry) => entry.type !== 'ok')) {
      const code = body.results.find((entry) => entry.type === 'error')?.error?.code
      throw new Error(`Database API rejected an import operation${code ? ` (${code})` : ''}`)
    }
    return body.results.map((entry) => entry.response)
  }

  const execute = (sql) => ({ type: 'execute', stmt: { sql } })
  const close = { type: 'close' }
  const [existing] = await pipeline(execute(tableNames), close)
  if (existing.result.rows.length) throw new Error('The target database must be empty')

  const source = new Sqlite(sourcePath, { fileMustExist: true, timeout: 5000 })
  try {
    source.exec('BEGIN IMMEDIATE')
    const snapshotPath = path.join(path.dirname(sourcePath), `before-turso-${Date.now()}.db`)
    const snapshotSource = new Sqlite(sourcePath, { readonly: true, fileMustExist: true })
    try {
      await snapshotSource.backup(snapshotPath)
      fs.chmodSync(snapshotPath, 0o600)
    } finally {
      snapshotSource.close()
    }
    const snapshot = new Sqlite(snapshotPath, { readonly: true, fileMustExist: true })
    try {
      if (snapshot.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('The backup failed its integrity check')
    } finally {
      snapshot.close()
    }

    const objects = source.prepare("SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid").all()
    if (objects.some((entry) => /CREATE VIRTUAL TABLE/i.test(entry.sql))) throw new Error('Virtual tables require a separate migration')
    const counts = []
    const chunks = []
    let current = ''
    function append(sql) {
      if (current.length + sql.length > 240000 && current) {
        chunks.push(current)
        current = ''
      }
      current += `${sql};\n`
    }

    for (const item of objects.filter((entry) => entry.type === 'table')) append(item.sql)
    for (const { name } of source.prepare(tableNames).all()) {
      const table = identifier(name)
      if (name === 'sqlite_sequence') append(`DELETE FROM ${table}`)
      const columns = source.prepare(`PRAGMA table_xinfo(${table})`).all().filter((column) => !column.hidden).map((column) => identifier(column.name)).join(', ')
      let count = 0
      for (const row of source.prepare(`SELECT ${columns} FROM ${table}`).raw().safeIntegers().iterate()) {
        append(`INSERT INTO ${table} (${columns}) VALUES (${row.map(literal).join(', ')})`)
        count++
      }
      counts.push({ table, count })
    }
    for (const item of objects.filter((entry) => entry.type !== 'table')) append(item.sql)
    if (current) chunks.push(current)

    await pipeline(execute('PRAGMA foreign_keys = OFF'), execute('BEGIN IMMEDIATE'))
    for (const sql of chunks) await pipeline({ type: 'sequence', sql })
    const results = await pipeline(...counts.map(({ table }) => execute(`SELECT COUNT(*) FROM ${table}`)))
    if (counts.some(({ count }, i) => Number(results[i].result.rows[0][0].value) !== count)) {
      throw new Error('At least one imported table has a different row count')
    }
    await pipeline(execute('COMMIT'), close)
    console.log(`Imported and verified ${counts.length} tables (${counts.reduce((total, row) => total + row.count, 0)} rows).`)
    console.log(`Verified source backup: ${path.basename(snapshotPath)}`)
    if (seconds > 0) {
      console.log(`The source write lock will expire in ${seconds} seconds or end when this instance restarts.`)
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000))
    }
  } catch (error) {
    if (baton) await pipeline(execute('ROLLBACK'), close).catch(() => {})
    throw error
  } finally {
    source.close()
  }
}

main().catch((error) => {
  console.error(`Migration stopped: ${error.message}`)
  process.exitCode = 1
})
