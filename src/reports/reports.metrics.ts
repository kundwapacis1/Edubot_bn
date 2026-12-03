// Pure reporting calculations (Phase 5.4 WP-1; plan §5–§7, T5.4-1/T5.4-2). No database access here: the service loads
// the facts with bounded grouped queries and these functions decide, so every rule is unit-testable.
import type { OrgRole, UserRole } from '@prisma/client'
import { STAFF_ACCOUNT_ROLES, qualifiesAsLearner } from '../common/lifecycle'
import type { AssignmentStatus } from '../assignments/statuses'

/** Mutually exclusive; tested in this order (plan §5): current → now staff → former → unclassified. */
export type Classification = 'current' | 'now_staff' | 'former' | 'unclassified'

/** One enrollment in the reporting scope, with the person's roles in the scope's organization. */
export interface EnrollmentFact {
  userId: string
  classId: string
  /** leftAt is null. */
  active: boolean
  orgRole: OrgRole | null
  accountRole: UserRole
}

/** A recognized staff role on the account or in the organization membership (T5.4-1). */
export const holdsStaffRole = (orgRole: OrgRole | null, accountRole: UserRole) => STAFF_ACCOUNT_ROLES.has(accountRole) || orgRole === 'teacher' || orgRole === 'admin'

/**
 * Each person in scope gets exactly one classification (plan §5, T5.4-1; WP-1 remediation):
 *  1. current      — an active enrollment that passes the shared Phase 5.3 rule (qualifiesAsLearner);
 *  2. now staff    — not current; an EXISTING enrollment in scope (active or ended); and a recognized staff role on the
 *                    account or in the organization membership;
 *  3. former       — not current, not now staff, with ended enrollment history (a transfer that kept them current
 *                    elsewhere in scope is caught at 1);
 *  4. unclassified — an active enrollment that is neither current nor now staff, with no ended enrollment: a
 *                    data-quality count, never a learner.
 */
export function classifyPeople(facts: readonly EnrollmentFact[]): Map<string, Classification> {
  const byUser = new Map<string, EnrollmentFact[]>()
  for (const f of facts) (byUser.get(f.userId) ?? byUser.set(f.userId, []).get(f.userId)!).push(f)
  const out = new Map<string, Classification>()
  for (const [userId, fs] of byUser) {
    if (fs.some((f) => f.active && qualifiesAsLearner(f.orgRole, f.accountRole))) out.set(userId, 'current')
    // Roles are the person's (account) and the organization's (membership): the same on every fact of one person.
    else if (fs.some((f) => holdsStaffRole(f.orgRole, f.accountRole))) out.set(userId, 'now_staff')
    else if (fs.some((f) => !f.active)) out.set(userId, 'former')
    else out.set(userId, 'unclassified')
  }
  return out
}

export interface PopulationCounts { current: number; nowStaff: number; former: number; unclassified: number }

/** Distinct people per classification (never a sum of class counts). */
export function countPopulation(classes: ReadonlyMap<string, Classification>): PopulationCounts {
  const c: PopulationCounts = { current: 0, nowStaff: 0, former: 0, unclassified: 0 }
  for (const k of classes.values()) {
    if (k === 'current') c.current++
    else if (k === 'now_staff') c.nowStaff++
    else if (k === 'former') c.former++
    else c.unclassified++
  }
  return c
}

/** A rate with its parts. A zero denominator gives `value: null` (unavailable), never 0 %. */
export interface Rate { numerator: number; denominator: number; value: number | null }
export const rate = (numerator: number, denominator: number): Rate => ({ numerator, denominator, value: denominator > 0 ? numerator / denominator : null })

/** A rate that also states, in words, which population it is computed over (WP-1 remediation, correction 3). */
export interface BasedRate extends Rate { basis: string }
export const RATE_BASIS = {
  assignment: 'Pairs of (current learner, non-archived assignment) in non-archived classes of the scope: the assignment-eligible population.',
  participation: 'Distinct current learners in the scope (archived classes as the archived filter selects) with at least one activity day in the period, divided by distinct current learners in the scope.',
} as const

/** A current learner's place in an active class (the pair basis of completion and hand-in rates). */
export interface ClassPlace { userId: string; classId: string }

/**
 * Completion and hand-in rates over (current learner, non-archived assignment of their active class) pairs (plan §6).
 * With the current status model both count the same pairs — `submitted` or `reviewed` — so they are equal by
 * definition; both fields are kept because the approved contract has both, and they must not be read as independent
 * indicators (WP-1 record).
 */
export function assignmentRates(places: readonly ClassPlace[], assignments: readonly { id: string; classId: string }[], statuses: ReadonlyMap<string, AssignmentStatus>): { completion: Rate; handIn: Rate } {
  const byClass = new Map<string, string[]>()
  for (const a of assignments) (byClass.get(a.classId) ?? byClass.set(a.classId, []).get(a.classId)!).push(a.id)
  let pairs = 0
  let done = 0
  for (const p of places) {
    for (const assignmentId of byClass.get(p.classId) ?? []) {
      pairs++
      const s = statuses.get(`${p.userId}|${assignmentId}`)
      if (s === 'submitted' || s === 'reviewed') done++
    }
  }
  return { completion: rate(done, pairs), handIn: rate(done, pairs) }
}

/**
 * Hand-in events (one per submission version, plan §6) and their class attribution (T5.4-2). A version of a project
 * that has hand-ins in more than one class cannot be reliably attributed: it is counted once and as `ambiguous`,
 * never assigned to a class.
 */
export function attributeHandIns(versionProjectIds: readonly string[], classesOfProject: ReadonlyMap<string, ReadonlySet<string>>): { events: number; ambiguous: number; byClass: Map<string, number> } {
  const byClass = new Map<string, number>()
  let ambiguous = 0
  for (const projectId of versionProjectIds) {
    const classes = classesOfProject.get(projectId)
    if (!classes || classes.size !== 1) { ambiguous++; continue }
    const [classId] = classes
    byClass.set(classId, (byClass.get(classId) ?? 0) + 1)
  }
  return { events: versionProjectIds.length, ambiguous, byClass }
}

/** The approved historical limitations (plan §7) that a report states instead of inventing values. */
export const LIMITATIONS = {
  lessonCompletionsInPeriod: 'Lesson completions in a date range are unavailable: the completion time is overwritten by later attempts.',
  xpInPeriod: 'XP gained in a date range is unavailable: there is no XP ledger.',
  pastStreaks: 'Past streaks are unavailable.',
  reviewHistory: 'Review history is incomplete: a later hand-in clears the earlier review fields; only reviews currently recorded are counted.',
  teacherActivity: 'Teacher activity is partial: only assignments created, reviews currently recorded and classes taught.',
  activityPerClass: 'Activity per class is unavailable: learner progress is not tied to a class.',
  projectActivity: 'Project activity is partial: last edit and available versions only.',
  enrollmentHistory: 'Enrollment history before transactional lifecycle events (5 November 2026) is partial.',
  participationTimeZone: 'Participation is approximate: activity days were recorded in each learner\'s own time zone and cannot be converted to the organization\'s.',
  rateOverlap: 'Completion rate and hand-in rate count the same (learner, assignment) pairs with the current status model.',
} as const
export type LimitationKey = keyof typeof LIMITATIONS
