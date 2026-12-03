// npm run retention [-- --dry-run]: run the retention job once against DATABASE_URL and print its report.
// The same job runs on a timer inside the API (RETENTION_INTERVAL_MINUTES); this is for local checks and operators.
import 'reflect-metadata'
import { NestFactory } from '@nestjs/core'
import { AppModule } from './app.module'
import { RetentionService } from './retention/retention.service'

async function main() {
  process.env.RETENTION_INTERVAL_MINUTES = '0' // this process runs the job once, never on a timer
  const dryRun = process.argv.includes('--dry-run')
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn', 'log'] })
  try {
    const report = await app.get(RetentionService).runOnce({ dryRun })
    console.log(JSON.stringify(report, null, 2))
    process.exitCode = report.failed.length ? 1 : 0
  } finally {
    await app.close()
  }
}
main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
