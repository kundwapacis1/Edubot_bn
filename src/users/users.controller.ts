import { Body, Controller, Get, Module, Patch } from '@nestjs/common'
import { ApiBearerAuth, ApiPropertyOptional, ApiTags } from '@nestjs/swagger'
import { IsIn, IsOptional, IsString, Length, Matches, MaxLength } from 'class-validator'
import { Me, type CurrentUser } from '../common/auth'
import { notFound } from '../common/errors'
import { PrismaService } from '../prisma/prisma.service'
import { publicUser } from '../auth/auth.service'

export class UpdateMeDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 60) displayName?: string
  @ApiPropertyOptional() @IsOptional() @Matches(/^#[0-9a-fA-F]{6}$/) color?: string
  @ApiPropertyOptional() @IsOptional() @IsIn(['A', 'B', 'C', 'D', 'E', 'F', 'G']) band?: string
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(10) locale?: string
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(64) timeZone?: string
}

@ApiTags('users')
@ApiBearerAuth()
@Controller('users')
export class UsersController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('me')
  async me(@Me() me: CurrentUser) {
    const u = await this.prisma.user.findFirst({ where: { id: me.id, deletedAt: null } })
    if (!u) throw notFound()
    return publicUser(u)
  }

  /** Profile fields only. The role is never changed here (and unknown fields such as `role` are refused). */
  @Patch('me')
  async update(@Me() me: CurrentUser, @Body() dto: UpdateMeDto) {
    const u = await this.prisma.user.update({
      where: { id: me.id },
      data: {
        ...(dto.displayName !== undefined ? { displayName: dto.displayName.trim() } : {}),
        ...(dto.color !== undefined ? { color: dto.color } : {}),
        ...(dto.band !== undefined ? { band: dto.band } : {}),
        ...(dto.locale !== undefined ? { locale: dto.locale } : {}),
        ...(dto.timeZone !== undefined ? { timeZone: dto.timeZone } : {}),
        revision: { increment: 1 },
      },
    })
    return publicUser(u)
  }
}

@Module({ controllers: [UsersController] })
export class UsersModule {}
