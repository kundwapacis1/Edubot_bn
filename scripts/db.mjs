// A private PostgreSQL cluster for local development and tests, created with the PostgreSQL binaries already installed on
// this machine. It lives in backend/.pgdata (git-ignored), listens on localhost only, uses its own port (5433 by default),
// and never touches any other PostgreSQL server. Trust authentication is used ONLY because the cluster is local-only;
// never use this setup for anything reachable from another machine.
//
//   node scripts/db.mjs start | stop | status
//   env: PG_BIN (folder with initdb/pg_ctl/psql), EDUBOT_PG_PORT (default 5433)
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const data = join(root, '.pgdata')
const port = process.env.EDUBOT_PG_PORT ?? '5433'
const isWin = process.platform === 'win32'
const defaultBin = isWin && existsSync('C:/Program Files/PostgreSQL/17/bin') ? 'C:/Program Files/PostgreSQL/17/bin' : ''
const bin = (name) => {
  const dir = process.env.PG_BIN ?? defaultBin
  return dir ? join(dir, isWin ? `${name}.exe` : name) : name
}
const run = (name, args, opts = {}) => spawnSync(bin(name), args, { encoding: 'utf8', ...opts })

function psql(db, sql) {
  return run('psql', ['-h', 'localhost', '-p', port, '-U', 'edubot', '-d', db, '-tAc', sql])
}

function status() {
  if (!existsSync(data)) return 'not created'
  const r = run('pg_ctl', ['-D', data, 'status'])
  return r.status === 0 ? 'running' : 'stopped'
}

function start() {
  if (!existsSync(data)) {
    const init = run('initdb', ['-D', data, '-U', 'edubot', '--auth=trust', '--encoding=UTF8', '--locale=C'], { stdio: 'inherit' })
    if (init.status !== 0) throw new Error('initdb failed')
  }
  if (status() !== 'running') {
    // stdio is not inherited: the server outlives this script and must not hold the caller's terminal open.
    const r = run('pg_ctl', ['-D', data, '-l', join(data, 'server.log'), '-o', `-p ${port} -c listen_addresses=localhost`, '-w', 'start'], { stdio: 'ignore' })
    if (r.status !== 0) throw new Error('pg_ctl start failed (see .pgdata/server.log)')
  }
  for (const db of ['edubot', 'edubot_test']) {
    const exists = psql('postgres', `SELECT 1 FROM pg_database WHERE datname='${db}'`).stdout.trim() === '1'
    if (!exists) {
      const r = psql('postgres', `CREATE DATABASE ${db}`)
      if (r.status !== 0) throw new Error(`could not create ${db}: ${r.stderr}`)
    }
  }
  console.log(`EduBot dev PostgreSQL is running on localhost:${port} (databases: edubot, edubot_test).`)
}

function stop() {
  if (status() === 'running') run('pg_ctl', ['-D', data, '-w', 'stop'], { stdio: 'inherit' })
  console.log('EduBot dev PostgreSQL stopped.')
}

const cmd = process.argv[2]
if (cmd === 'start') start()
else if (cmd === 'stop') stop()
else if (cmd === 'status') console.log(status())
else { console.error('usage: node scripts/db.mjs start|stop|status'); process.exit(2) }
