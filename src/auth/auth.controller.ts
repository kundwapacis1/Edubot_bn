import { Body, Controller, Get, HttpCode, Inject, Module, Param, Post, Req, Res } from '@nestjs/common'
import { JwtModule } from '@nestjs/jwt'
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger'
import { RateLimit } from '../common/rateLimit'
import type { Request, Response } from 'express'
import { CONFIG, loadConfig, type AppConfig } from '../config/config'
import { Me, Public, type CurrentUser } from '../common/auth'
import { AuthService, type IssuedSession } from './auth.service'
import { ClassLoginDto, LoginDto, RegisterDto } from './auth.dto'
import { CredentialsService } from './credentials.service'

export const REFRESH_COOKIE = 'edubot_refresh'
export const REFRESH_PATH = '/api/v1/auth'

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  /** The refresh token travels only in an HttpOnly cookie scoped to the auth routes; the body carries the access token. */
  private send(res: Response, s: IssuedSession) {
    res.cookie(REFRESH_COOKIE, s.refreshToken, {
      httpOnly: true, sameSite: 'lax', secure: this.config.nodeEnv === 'production', path: REFRESH_PATH, expires: s.refreshExpiresAt,
    })
    return { user: s.user, accessToken: s.accessToken, expiresAt: s.expiresAt }
  }

  @Public()
  @RateLimit(5, 3_600_000)
  @Post('register')
  async register(@Body() dto: RegisterDto, @Req() req: Request & { requestId?: string }, @Res({ passthrough: true }) res: Response) {
    return this.send(res, await this.auth.register(dto, req.ip, req.requestId))
  }

  @Public()
  @RateLimit(10, 60_000)
  @HttpCode(200)
  @Post('login')
  async login(@Body() dto: LoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.send(res, await this.auth.login(dto, req.ip))
  }

  // A classroom signs in from one address: the real limits are per class and per learner (AuthService).
  @Public()
  @RateLimit(120, 60_000)
  @HttpCode(200)
  @Post('login/class')
  async loginWithClass(@Body() dto: ClassLoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.send(res, await this.auth.loginWithClass(dto, req.ip))
  }

  @Public()
  @RateLimit(30, 60_000)
  @Get('class-lookup/:code')
  classLookup(@Param('code') code: string) {
    return this.auth.classLookup(code)
  }

  @Public()
  @ApiCookieAuth(REFRESH_COOKIE)
  @HttpCode(200)
  @Post('refresh')
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const token = (req.cookies as Record<string, string> | undefined)?.[REFRESH_COOKIE]
    return this.send(res, await this.auth.refresh(token))
  }

  @HttpCode(204)
  @Post('logout')
  async logout(@Me() me: CurrentUser, @Res({ passthrough: true }) res: Response): Promise<void> {
    await this.auth.logout(me.sessionId)
    res.clearCookie(REFRESH_COOKIE, { path: REFRESH_PATH })
  }
}

@Module({
  imports: [JwtModule.registerAsync({ global: true, useFactory: () => ({ secret: loadConfig().jwtAccessSecret, signOptions: { algorithm: 'HS256' }, verifyOptions: { algorithms: ['HS256'] } }) })],
  controllers: [AuthController],
  providers: [AuthService, CredentialsService, { provide: CONFIG, useFactory: () => loadConfig() }],
  exports: [AuthService, CredentialsService, CONFIG],
})
export class AuthModule {}
