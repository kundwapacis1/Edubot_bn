// Authentication is ON by default for every route: the global guard verifies the access token, then loads the user so
// a deleted account or a revoked session stops working immediately. Identity is never read from a request body.
import { CanActivate, createParamDecorator, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import { JwtService } from '@nestjs/jwt'
import type { UserRole } from '@prisma/client'
import type { Request } from 'express'
import { PrismaService } from '../prisma/prisma.service'
import { unauthenticated } from './errors'

export interface CurrentUser {
  id: string
  role: UserRole
  sessionId: string
}

export interface AccessClaims {
  sub: string
  sid: string
}

const PUBLIC = 'edubot:public'
/** The route needs no access token (sign-in, refresh, health, class picker). */
export const Public = () => SetMetadata(PUBLIC, true)

@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC, [ctx.getHandler(), ctx.getClass()])) return true
    const req = ctx.switchToHttp().getRequest<Request & { user?: CurrentUser }>()
    const header = req.headers.authorization ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7) : ''
    if (!token) throw unauthenticated()
    let claims: AccessClaims
    try {
      claims = await this.jwt.verifyAsync<AccessClaims>(token)
    } catch (err) {
      throw unauthenticated('Your session has expired. Please sign in again.', (err as Error)?.name === 'TokenExpiredError' ? 'token_expired' : 'unauthenticated')
    }
    const session = await this.prisma.session.findUnique({ where: { id: claims.sid }, include: { user: true } })
    if (!session || session.revokedAt || session.userId !== claims.sub || session.user.deletedAt) throw unauthenticated()
    req.user = { id: session.user.id, role: session.user.role, sessionId: session.id }
    return true
  }
}

/** The authenticated user (from the token, never from the body). */
export const Me = createParamDecorator((_: unknown, ctx: ExecutionContext): CurrentUser => {
  const req = ctx.switchToHttp().getRequest<Request & { user?: CurrentUser }>()
  if (!req.user) throw unauthenticated()
  return req.user
})
