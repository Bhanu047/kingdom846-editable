const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const SqliteDatabase = require('better-sqlite3')

function openDatabase(env = process.env) {
  const { TURSO_DATABASE_URL: url, TURSO_AUTH_TOKEN: authToken } = env

  if (!url && !authToken) {
    const databasePath = env.DB_PATH || path.join(process.cwd(), 'data.db')
    const db = new SqliteDatabase(databasePath)
    db.pragma('journal_mode = WAL')
    return { db, databasePath, backupDatabase: (destination) => db.backup(destination) }
  }

  if (!url || !authToken) {
    throw new Error('TURSO_DATABASE_URL and TURSO_AUTH_TOKEN must both be set')
  }

  const LibsqlDatabase = require('libsql')
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kingdom846-'))
  const databasePath = path.join(directory, 'replica.db')
  let replica

  try {
    // Turso is the primary. The local file is a disposable read replica.
    replica = new LibsqlDatabase(databasePath, { syncUrl: url, authToken, readYourWrites: true })
    replica.sync()
    const admins = replica.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").all()
    if (!admins.length) throw new Error('the imported database has no administrator')
  } catch (error) {
    replica?.close()
    fs.rmSync(directory, { recursive: true, force: true })
    throw new Error('Cannot open the imported Kingdom 846 database on Turso', { cause: error })
  }

  const db = {
    exec: replica.exec.bind(replica),
    transaction: replica.transaction.bind(replica),
    prepare(sql) {
      const statement = replica.prepare(sql)
      return {
        all: statement.all.bind(statement),
        run: statement.run.bind(statement),
        // libsql adds a timing field to get() results. Keep API rows consistent.
        get: (...parameters) => statement.all(...parameters)[0],
      }
    },
  }

  async function backupDatabase(destination) {
    replica.sync()
    const source = new SqliteDatabase(databasePath, { readonly: true })
    try {
      await source.backup(destination)
    } finally {
      source.close()
    }
  }

  return { db, databasePath, backupDatabase }
}

module.exports = { openDatabase }
