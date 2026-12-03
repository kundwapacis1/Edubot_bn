// A learner's status on an assignment, shared by the assignments and progress modules (classroom-contract.md §5).
import type { Assignment } from '@prisma/client'
import type { PrismaService } from '../prisma/prisma.service'

export type AssignmentStatus = 'not_started' | 'in_progress' | 'submitted' | 'reviewed'

/**
 * Every learner's status for every assignment in two queries (instead of two per pair): a hand-in decides
 * submitted/reviewed, otherwise a live project for the assignment means in progress. Key: `${userId}|${assignmentId}`.
 */
export async function assignmentStatuses(prisma: PrismaService, userIds: string[], assignmentIds: string[]): Promise<Map<string, AssignmentStatus>> {
  const out = new Map<string, AssignmentStatus>()
  if (!userIds.length || !assignmentIds.length) return out
  const [subs, projects] = await Promise.all([
    prisma.submission.findMany({ where: { assignmentId: { in: assignmentIds }, ownerId: { in: userIds } }, select: { ownerId: true, assignmentId: true, status: true } }),
    prisma.project.findMany({ where: { assignmentId: { in: assignmentIds }, ownerId: { in: userIds }, deletedAt: null }, select: { ownerId: true, assignmentId: true } }),
  ])
  for (const p of projects) out.set(`${p.ownerId}|${p.assignmentId}`, 'in_progress')
  for (const s of subs) out.set(`${s.ownerId}|${s.assignmentId}`, s.status === 'reviewed' ? 'reviewed' : 'submitted')
  return out
}

/**
 * Archiving (decision D4) takes an assignment out of active work, it never deletes it: a learner who has not started it
 * no longer sees it, while a learner with a project or a hand-in for it keeps the assignment, their work and the review.
 */
export const visibleToLearner = (a: Pick<Assignment, 'archivedAt'>, status: AssignmentStatus) => !a.archivedAt || status !== 'not_started'
