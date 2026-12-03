import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'
import { IsEmail, IsIn, IsOptional, IsString, Length, Matches, MaxLength, MinLength } from 'class-validator'

export const USERNAME = /^[a-z0-9._-]{3,30}$/

export class RegisterDto {
  @ApiProperty() @IsString() @Length(1, 60) displayName!: string
  @ApiPropertyOptional() @IsOptional() @IsEmail() @MaxLength(254) email?: string
  @ApiPropertyOptional({ pattern: USERNAME.source }) @IsOptional() @Matches(USERNAME) username?: string
  @ApiProperty({ minLength: 10 }) @IsString() @MinLength(10) @MaxLength(200) password!: string
  @ApiProperty({ enum: ['student', 'teacher', 'parent'] }) @IsIn(['student', 'teacher', 'parent']) role!: 'student' | 'teacher' | 'parent'
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(10) locale?: string
}

export class LoginDto {
  @ApiProperty({ description: 'email or username' }) @IsString() @Length(1, 254) login!: string
  @ApiProperty() @IsString() @Length(1, 200) password!: string
}

export class ClassLoginDto {
  @ApiProperty() @IsString() @Length(4, 12) code!: string
  @ApiProperty() @IsString() @Length(4, 80) userId!: string
  @ApiProperty() @IsString() @Matches(/^[0-9]{4,12}$/) pin!: string
}
