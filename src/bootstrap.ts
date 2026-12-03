// Builds the HTTP application exactly the same way for the server and for the tests.
import { type INestApplication, Logger, ValidationPipe } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger'
import cookieParser from 'cookie-parser'
import helmet from 'helmet'
import { json } from 'express'
import { AppModule } from './app.module'
import { ErrorFilter } from './common/errors'
import { requestId } from './common/util'
import { loadConfig } from './config/config'

export async function createApp(opts: { logger?: boolean } = {}): Promise<INestApplication> {
  const config = loadConfig()
  const app = await NestFactory.create(AppModule, { logger: opts.logger === false ? false : ['error', 'warn', 'log'], bodyParser: false })
  // Bodies: sync batches up to 4 MB; everything else is far smaller (content ≤ 2 MB is checked per document).
  app.use(json({ limit: '4mb' }))
  app.use(requestId)
  app.use(cookieParser())
  app.use(helmet())
  // Content-Disposition is exposed so a browser app on an allowed origin can read the server's file name of a report
  // export (Phase 5.4 completion remediation R5). Nothing else changes: same origins, same credentials rule.
  app.enableCors({ origin: config.corsOrigins.length ? config.corsOrigins : false, credentials: true, exposedHeaders: ['Content-Disposition'] })
  app.setGlobalPrefix('api/v1')
  // Unknown fields are refused (400): a body can never smuggle ownerId, userId, organizationId or role.
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: false } }))
  app.useGlobalFilters(new ErrorFilter())
  return app
}

export function openApiDocument(app: INestApplication): OpenAPIObject {
  const doc = new DocumentBuilder()
    .setTitle('EduBot API')
    .setDescription('Identity, classes, projects, versions and offline sync for EduBot. Identity always comes from the bearer token; inaccessible resources answer 404. See docs/architecture.')
    .setVersion('1.0.0')
    .addBearerAuth()
    .addCookieAuth('edubot_refresh')
    .build()
  return SwaggerModule.createDocument(app, doc)
}

export async function start(): Promise<void> {
  const app = await createApp()
  SwaggerModule.setup('api/docs', app, openApiDocument(app))
  const { port } = loadConfig()
  await app.listen(port)
  new Logger('EduBot').log(`API listening on http://localhost:${port}/api/v1 (docs: /api/docs)`)
}
