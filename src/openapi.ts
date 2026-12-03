// npm run openapi: writes the OpenAPI document generated from the running code to docs/architecture/api/openapi.generated.json.
import 'reflect-metadata'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createApp, openApiDocument } from './bootstrap'

async function main() {
  const app = await createApp({ logger: false })
  await app.init()
  const out = resolve(__dirname, '..', '..', 'docs', 'architecture', 'api', 'openapi.generated.json')
  writeFileSync(out, JSON.stringify(openApiDocument(app), null, 2) + '\n')
  await app.close()
  console.log(`wrote ${out}`)
}
void main()
