// Passwords and PINs: Argon2id hashes only, never stored or logged in clear. Failed attempts lock the credential for a
// while (PIN guessing is the main risk for classroom sign-in).
import { Injectable } from '@nestjs/common'
import { hash, verify } from '@node-rs/argon2'
import { randomInt } from 'node:crypto'
import type { CredentialKind } from '@prisma/client'
import { PrismaService } from '../prisma/prisma.service'
import { newId } from '../common/util'

export const MAX_FAILED_ATTEMPTS = 5
export const LOCK_MINUTES = 5

// Argon2id (algorithm 2) with OWASP-recommended minimums.
const ARGON = { algorithm: 2 as const, memoryCost: 19_456, timeCost: 2, parallelism: 1 }

@Injectable()
export class CredentialsService {
  constructor(private readonly prisma: PrismaService) {}

  hash(secret: string): Promise<string> {
    return hash(secret, ARGON)
  }

  async set(userId: string, kind: CredentialKind, secret: string): Promise<void> {
    const h = await this.hash(secret)
    await this.prisma.credential.upsert({
      where: { userId_kind: { userId, kind } },
      create: { id: newId('cred'), userId, kind, hash: h },
      update: { hash: h, failedAttempts: 0, lockedUntil: null },
    })
  }

  /** True when the secret matches. Counts failures and refuses while locked (without revealing which). */
  async check(userId: string, kind: CredentialKind, secret: string): Promise<boolean> {
    const cred = await this.prisma.credential.findUnique({ where: { userId_kind: { userId, kind } } })
    if (!cred) {
      await this.hash(secret) // same timing as a real check
      return false
    }
    if (cred.lockedUntil && cred.lockedUntil > new Date()) return false
    const ok = await verify(cred.hash, secret).catch(() => false)
    if (ok) {
      if (cred.failedAttempts || cred.lockedUntil) await this.prisma.credential.update({ where: { id: cred.id }, data: { failedAttempts: 0, lockedUntil: null } })
      return true
    }
    const failed = cred.failedAttempts + 1
    await this.prisma.credential.update({
      where: { id: cred.id },
      data: failed >= MAX_FAILED_ATTEMPTS ? { failedAttempts: 0, lockedUntil: new Date(Date.now() + LOCK_MINUTES * 60_000) } : { failedAttempts: failed },
    })
    return false
  }

  /** A one-time credential a teacher hands to a young learner: a 6-digit PIN. */
  newPin(): string {
    return String(randomInt(0, 1_000_000)).padStart(6, '0')
  }
}
