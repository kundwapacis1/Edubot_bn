// Pure helpers for the Phase 5.4 report rows (WP-3 to WP-5). They reuse the WP-1 rules (classifyPeople,
// countPopulation, assignmentRates, attributeHandIns) and only group their inputs per class, learner or teacher, so
// there is one definition of every figure. No database access here.
import type { Classification } from './reports.metrics'

/** Hand-in events per class (T5.4-2). A version of a project handed in to more than one class is never assigned to a
 *  class: it counts as `classAmbiguous` in EVERY class row it touches, and never as `attributed`. */
export function handInsPerClass(versionProjectIds: readonly string[], classesOfProject: ReadonlyMap<string, ReadonlySet<string>>, classIds: readonly string[]): Map<string, { attributed: number; classAmbiguous: number }> {
  const out = new Map(classIds.map((id) => [id, { attributed: 0, classAmbiguous: 0 }]))
  for (const projectId of versionProjectIds) {
    const classes = classesOfProject.get(projectId)
    if (!classes || classes.size === 0) continue
    if (classes.size === 1) {
      const [only] = classes
      const row = out.get(only)
      if (row) row.attributed++
      continue
    }
    for (const c of classes) {
      const row = out.get(c)
      if (row) row.classAmbiguous++
    }
  }
  return out
}

/** The `status` filter of the learner report (plan §9.1). "all" includes unclassified enrollments. */
export type LearnerStatusFilter = 'current' | 'staff' | 'former' | 'all'
export const matchesLearnerStatus = (status: LearnerStatusFilter, c: Classification) =>
  status === 'all' || (status === 'current' && c === 'current') || (status === 'staff' && c === 'now_staff') || (status === 'former' && c === 'former')

/** Group rows by a key (insertion order kept). */
export function groupBy<T, K>(rows: readonly T[], key: (r: T) => K): Map<K, T[]> {
  const out = new Map<K, T[]>()
  for (const r of rows) {
    const k = key(r)
    const list = out.get(k)
    if (list) list.push(r)
    else out.set(k, [r])
  }
  return out
}

/** Report texts added by WP-3 to WP-5 (the WP-1 texts in reports.metrics.ts are reused unchanged). */
export const ROW_NOTES = {
  archivedClassRates: 'Archived class: completion and hand-in rates are active statistics and are not calculated for archived classes (D5.4-8).',
  participationPerClass: 'Participation per class is unavailable: activity days are recorded per learner and are not tied to a class.',
  teacherScopeTotals: 'Whole-learner totals (lessons, XP, badges, guided challenges, streak) are unavailable in teacher scope: they are not attributable to a class (T5.4-6).',
  teacherRows: 'Teacher rows list the people currently assigned to a class of the organization. Assignments and reviews by people no longer assigned to any class are counted in the totals but have no row.',
  progressCurrent: 'Progress figures are current totals, not totals for the selected period.',
  handInHistoryCap: 'Hand-in history is limited to the most recent 500 events in the period.',
} as const
