/** Structured identifiers safe for operator logs. Never serialize error messages, stacks, or arbitrary metadata. */
export interface SafeErrorInfo {
  name: string
  code?: string
  model?: string
  target?: string[]
}

const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_]{0,63}$/

export function safeErrorInfo(error: unknown): SafeErrorInfo {
  if (!error || typeof error !== 'object') return { name: 'UnknownError' }
  const value = error as { name?: unknown; code?: unknown; errorCode?: unknown; meta?: unknown }
  const name = typeof value.name === 'string' && IDENTIFIER.test(value.name) ? value.name : 'Error'
  const rawCode = typeof value.code === 'string' ? value.code : value.errorCode
  const code = typeof rawCode === 'string' && /^[A-Z0-9]{5}$/.test(rawCode) ? rawCode : undefined
  const meta = value.meta && typeof value.meta === 'object' ? value.meta as { modelName?: unknown; target?: unknown } : undefined
  const model = typeof meta?.modelName === 'string' && IDENTIFIER.test(meta.modelName) ? meta.modelName : undefined
  const rawTarget = Array.isArray(meta?.target) ? meta.target : typeof meta?.target === 'string' ? [meta.target] : []
  const target = rawTarget.filter((item): item is string => typeof item === 'string' && IDENTIFIER.test(item)).slice(0, 6)
  return { name, ...(code ? { code } : {}), ...(model ? { model } : {}), ...(target.length ? { target } : {}) }
}

export function safeErrorLabel(error: unknown): string {
  const info = safeErrorInfo(error)
  return `${info.name}${info.code ? ` (${info.code})` : ''}`
}
