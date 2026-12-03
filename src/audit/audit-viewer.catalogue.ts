// Phase 5.5 — the audit viewer's action catalogue (plan revision 4, §5.1). A POSITIVE allow-list: only these actions
// are ever listed, filtered, opened or exported. Learner classroom sign-ins (auth.class_login*, D5.5-5), learner project
// events (project.*, D5.5-6), account-level events (no organization, D5.5-2) and any action not listed here never leave
// the server through the viewer. A new write action stays invisible until it is deliberately added here.
import { LIFECYCLE_EVENTS } from './audit.service'

export const CATEGORIES = ['organization', 'members', 'classes', 'enrollment', 'learners', 'resources', 'audit'] as const
export type Category = (typeof CATEGORIES)[number]

export const CATEGORY_LABEL: Record<Category, string> = {
  organization: 'Organization', members: 'Members', classes: 'Classes', enrollment: 'Enrollment', learners: 'Learner accounts', resources: 'Resources', audit: 'Audit',
}

/** action → category. The keys ARE the allow-list. */
export const ACTION_CATEGORY = {
  'organization.created': 'organization',
  'organization.updated': 'organization',
  'membership.added': 'members',
  'membership.role_changed': 'members',
  'membership.removed': 'members',
  'class.created': 'classes',
  'class.archived': 'classes',
  'class.restored': 'classes',
  'class.code_rotated': 'classes',
  'class.join_code_enabled': 'classes',
  'class.join_code_disabled': 'classes',
  'class.sign_in_enabled': 'classes',
  'class.sign_in_disabled': 'classes',
  'class.teacher_added': 'classes',
  'class.teacher_removed': 'classes',
  'enrollment.joined': 'enrollment',
  'enrollment.rejoined': 'enrollment',
  'enrollment.removed': 'enrollment',
  'enrollment.left': 'enrollment',
  'enrollment.transferred_out': 'enrollment',
  'enrollment.transferred_in': 'enrollment',
  'learner.created': 'learners',
  'learners.imported': 'learners',
  'credential.reset': 'learners',
  'resource.created': 'resources',
  'resource.updated': 'resources',
  'resource.archived': 'resources',
  'resource.approved': 'resources',
  'resource.rejected': 'resources',
  'resource.published': 'resources',
  'audit.exported': 'audit',
} as const satisfies Record<string, Category>
export type AllowedAction = keyof typeof ACTION_CATEGORY
export const ALLOWED_ACTIONS = Object.keys(ACTION_CATEGORY) as AllowedAction[]
export const isAllowedAction = (a: string): a is AllowedAction => Object.prototype.hasOwnProperty.call(ACTION_CATEGORY, a)
export const actionsOf = (category: Category): AllowedAction[] => ALLOWED_ACTIONS.filter((a) => ACTION_CATEGORY[a] === category)

/** Written in the change's own transaction (lifecycle events, Phase 5.3 WP-1) or strictly (audit.exported); the rest best effort. */
export const writeModeOf = (action: string): 'transactional' | 'best_effort' =>
  action === 'audit.exported' || Object.prototype.hasOwnProperty.call(LIFECYCLE_EVENTS, action) ? 'transactional' : 'best_effort'

/** The type of the related subject for each action that has one (lifecycle events by their fixed type; P1/P3 users). */
export function relatedTypeOf(action: string): 'class' | 'organization' | 'user' | null {
  const life = (LIFECYCLE_EVENTS as Record<string, { related: string }>)[action]
  if (life) return life.related as 'class' | 'organization'
  if (action.startsWith('membership.') || action === 'class.teacher_added' || action === 'class.teacher_removed') return 'user'
  return null
}

/** The primary subject's type; rows written before Phase 5.3 WP-1 used `enrollment` for the learner (same id). */
export const subjectTypeOf = (entity: string) => (entity === 'enrollment' ? 'user' : entity)

export interface Labels { actor: string; subject: string; related: string | null; self: boolean }

const or = (s: string | null, fallback: string) => s ?? fallback

/** One plain-language sentence per allowed action. Labels are already resolved (inside the organization only). */
export function describe(action: AllowedAction, l: Labels, extra: { period?: string; filters?: string } = {}): string {
  const a = l.actor
  const s = l.subject
  const r = l.related
  switch (action) {
    case 'organization.created': return `${a} created the organization`
    case 'organization.updated': return `${a} changed the organization settings`
    case 'membership.added': return `${a} added ${or(r, 'a member')} to the organization`
    case 'membership.role_changed': return `${a} changed the role of ${or(r, 'a member')}`
    case 'membership.removed': return l.self ? `${a} left the organization` : `${a} removed ${or(r, 'a member')} from the organization`
    case 'class.created': return `${a} created ${s}`
    case 'class.archived': return `${a} archived ${s}`
    case 'class.restored': return `${a} restored ${s}`
    case 'class.code_rotated': return `${a} changed the join code of ${s}`
    case 'class.join_code_enabled': return `${a} turned on joining with a code for ${s}`
    case 'class.join_code_disabled': return `${a} turned off joining with a code for ${s}`
    case 'class.sign_in_enabled': return `${a} turned on classroom sign-in for ${s}`
    case 'class.sign_in_disabled': return `${a} turned off classroom sign-in for ${s}`
    case 'class.teacher_added': return `${a} added ${or(r, 'a co-teacher')} as a teacher of ${s}`
    case 'class.teacher_removed': return `${a} removed ${or(r, 'a co-teacher')} as a teacher of ${s}`
    case 'enrollment.joined': return `${s} joined ${or(r, 'a class')}`
    case 'enrollment.rejoined': return `${s} rejoined ${or(r, 'a class')}`
    case 'enrollment.removed': return `${a} removed ${s} from ${or(r, 'a class')}`
    case 'enrollment.left': return `${s} left ${or(r, 'a class')}`
    case 'enrollment.transferred_out': return `${a} moved ${s} out of ${or(r, 'a class')}`
    case 'enrollment.transferred_in': return `${a} moved ${s} into ${or(r, 'a class')}`
    case 'learner.created': return `${a} created a learner account for ${s}`
    case 'learners.imported': return `${a} imported learners into ${s}`
    case 'credential.reset': return `${a} reset the sign-in details of ${s}`
    case 'resource.created': return `${a} created the resource ${s}`
    case 'resource.updated': return `${a} updated the resource ${s}`
    case 'resource.archived': return `${a} archived the resource ${s}`
    case 'resource.approved': return `${a} approved the resource ${s}`
    case 'resource.rejected': return `${a} rejected the resource ${s}`
    case 'resource.published': return `${a} published the resource ${s}`
    case 'audit.exported': return `${a} exported the activity log${extra.period ? ` for ${extra.period}` : ''}${extra.filters ? ` (filters: ${extra.filters})` : ''}`
  }
}

/** What an event does not record (plan §5.5, §5.9). */
export function notRecorded(action: AllowedAction, row: { relatedEntityId: string | null; entity: string }): string[] {
  const out: string[] = []
  if (writeModeOf(action) === 'best_effort') out.push('Written after the action; an event like this may be missing.')
  if (action === 'membership.role_changed') out.push('The previous and new roles are not recorded.')
  if (action.startsWith('membership.') && !row.relatedEntityId) out.push('The person concerned was not recorded (an event written before Phase 5.5).')
  if ((action === 'class.teacher_added' || action === 'class.teacher_removed') && !row.relatedEntityId) out.push('The co-teacher was not recorded (an event written before Phase 5.5).')
  if (Object.prototype.hasOwnProperty.call(LIFECYCLE_EVENTS, action) && !row.relatedEntityId) out.push('The class was not recorded (an event written before Phase 5.3).')
  if (action === 'organization.updated') out.push('Which settings changed, and their values, are not recorded.')
  if (action === 'learners.imported') out.push('The number and names of the imported learners are not recorded here; each learner account has its own event.')
  if (action === 'audit.exported') out.push('The exported rows are not recorded.', 'This event shows that the server built and released the file, not that it reached the device.')
  return out
}

/** The coverage limitations shown with every list, detail and export (plan §5.9). */
export const LIMITATIONS = [
  'Some events are written after the action (best effort) and may be missing.',
  'Older events may not name the class or the person concerned; events are not rewritten when coverage improves.',
  'Role changes do not record the previous or the new role.',
  'Organization-setting events do not record which setting changed or its value.',
  'Class renames and grade changes are not recorded.',
  'Learner classroom sign-ins and learner project activity are not shown.',
  'An export event records the period and the filter categories of an export, not its rows, and not which person or class a filter named.',
  'An export event means the server built and released the file; it does not prove the file reached the device.',
] as const
