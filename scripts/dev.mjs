// Development server: the TypeScript compiler in watch mode + Node restarting on each rebuild.
// (tsx/esbuild cannot be used to run the app: it does not emit the decorator metadata NestJS needs for injection.)
//
//   npm run start:dev
import { spawn, spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const tsc = resolve(root, 'node_modules', 'typescript', 'bin', 'tsc')

// One full build first, so the server starts from current code.
const first = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.build.json'], { cwd: root, stdio: 'inherit' })
if (first.status !== 0) process.exit(first.status ?? 1)

const children = [
  spawn(process.execPath, [tsc, '-p', 'tsconfig.build.json', '--watch', '--preserveWatchOutput'], { cwd: root, stdio: 'inherit' }),
  spawn(process.execPath, ['--watch-path=dist', 'dist/main.js'], { cwd: root, stdio: 'inherit' }),
]
const stop = () => { for (const c of children) c.kill() }
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
for (const c of children) c.on('exit', (code) => { stop(); process.exit(code ?? 0) })
