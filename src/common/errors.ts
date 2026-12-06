// One error shape for the whole API (docs/architecture/api/api-conventions.md):
//   { "error": { "code", "message", "requestId", "details"? } }
// Messages are safe to show a learner. Nothing internal (stack, SQL, other tenants) is ever returned.
import { ArgumentsHost, Catch, HttpException, HttpStatus, Logger, type ExceptionFilter } from '@nestjs/common'
import type { Request, Response } from 'express'
import { DATABASE_UNAVAILABLE_CODES, safeErrorInfo } from './safe-error'

/** The matched route pattern (`/api/v1/classes/:id`), never the concrete URL, which can carry codes or ids in its query. */
const routeOf = (req: Request): string => {
  const path = (req as Request & { route?: { path?: unknown } }).route?.path
  return typeof path === 'string' ? `${req.baseUrl ?? ''}${path}` : 'unmatched'
}

export class ApiError extends HttpException {
  readonly code: string
  readonly details?: { field: string; issue: string }[]
  readonly extra?: Record<string, unknown>
  constructor(status: number, code: string, message: string, details?: { field: string; issue: string }[], extra?: Record<string, unknown>) {
    super(message, status)
    this.code = code
    this.details = details
    this.extra = extra
  }
}

/** Missing OR not visible to the caller — the two are indistinguishable on purpose (ADR-020). */
export const notFound = (what = 'That') => new ApiError(404, 'not_found', `${what} could not be found.`)
export const forbidden = (message = 'You can see this but you cannot do that.') => new ApiError(403, 'forbidden', message)
export const conflict = (code: string, message: string, extra?: Record<string, unknown>) => new ApiError(409, code, message, undefined, extra)
export const unprocessable = (code: string, message: string) => new ApiError(422, code, message)
export const badRequest = (message: string, details?: { field: string; issue: string }[]) => new ApiError(400, 'bad_request', message, details)
export const unauthenticated = (message = 'Please sign in again.', code = 'unauthenticated') => new ApiError(401, code, message)

const CODE_BY_STATUS: Record<number, string> = {
  400: 'bad_request', 401: 'unauthenticated', 403: 'forbidden', 404: 'not_found', 409: 'conflict', 410: 'gone', 413: 'content_too_large',
  422: 'validation_failed', 429: 'rate_limited', 503: 'unavailable',
}

@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly log = new Logger('Errors')

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>()
    const req = host.switchToHttp().getRequest<Request & { requestId?: string }>()
    const requestId = req.requestId
    if (exception instanceof ApiError) {
      res.status(exception.getStatus()).json({ error: { code: exception.code, message: exception.message, requestId, ...(exception.details ? { details: exception.details } : {}), ...(exception.extra ?? {}) } })
      return
    }
    if (exception instanceof HttpException) {
      const status = exception.getStatus()
      const body = exception.getResponse()
      const raw = typeof body === 'object' && body && 'message' in body ? (body as { message: unknown }).message : exception.message
      const details = Array.isArray(raw) ? raw.map((m) => ({ field: String(m).split(' ')[0], issue: String(m) })) : undefined
      const message = status === 404 ? 'That could not be found.' : status === 429 ? 'Too many requests. Please wait a moment.' : Array.isArray(raw) ? 'Some fields are not valid.' : String(raw)
      res.status(status).json({ error: { code: CODE_BY_STATUS[status] ?? `http_${status}`, message, requestId, ...(details ? { details } : {}) } })
      return
    }
    // Body too large (raised by the JSON parser before Nest sees the request).
    if (exception && typeof exception === 'object' && (exception as { type?: string }).type === 'entity.too.large') {
      res.status(413).json({ error: { code: 'content_too_large', message: 'That is too large to save.', requestId } })
      return
    }
    if (exception && typeof exception === 'object' && (exception as { type?: string }).type === 'entity.parse.failed') {
      res.status(400).json({ error: { code: 'invalid_json', message: 'The request is not valid JSON.', requestId } })
      return
    }
    // Safe details only (code, table/column, SQLSTATE, fixed hint, code locations): enough to tell a missing table from a
    // refused permission or an unreachable database, without the message (which can quote request data).
    const info = safeErrorInfo(exception, { stack: true })
    this.log.error(`[${requestId}] unexpected error ${JSON.stringify({ method: req.method, route: routeOf(req), error: info })}`)
    // The database being unreachable or out of connections is temporary: say so (503) instead of a generic failure.
    if (info.code && DATABASE_UNAVAILABLE_CODES.has(info.code)) {
      res.status(HttpStatus.SERVICE_UNAVAILABLE).json({ error: { code: 'unavailable', message: 'The service is busy or briefly unavailable. Please try again in a moment.', requestId } })
      return
    }
    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({ error: { code: 'internal', message: 'Something went wrong on our side. Please try again.', requestId } })
  }
}
