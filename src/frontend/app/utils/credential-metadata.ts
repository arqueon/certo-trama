import { safeHttpUrl } from './portal'

const types: Record<string, string> = {
  MicroCredential: 'Microcredencial', Course: 'Curso', Certificate: 'Certificado',
  CertificateOfCompletion: 'Certificado de finalización', Diploma: 'Diploma',
  Badge: 'Insignia', Degree: 'Grado', Certification: 'Certificación',
  Achievement: 'Logro', Assessment: 'Evaluación', Competency: 'Competencia',
}
// Las credenciales emitidas por la consola antes del 12-oct-2026 llevan el campo de
// formación con su clave CINE-F delante («cinef_01 · Educación») y el criterio sin punto
// antes de «Ficha activada por…». Solo se arregla la presentación: lo firmado no cambia.
export function fieldOfStudyLabel(value: unknown) {
  return typeof value === 'string' ? value.replace(/^cinef_\d+\s*·\s*/i, '').trim() : ''
}
export function criteriaText(value: unknown) {
  if (typeof value !== 'string' || value === 'Criteria not specified') return ''
  return value.replace(/([^.!?…\s])\s+(Ficha activada por )/, '$1. $2').replace(/; instancia que decide: /, '. Instancia que decide: ')
}
// Habilidades: alignment ceasn:Competency con el marco que nombra cada instancia.
// targetDescription «Respaldada por RA1: …» dice qué resultado las respalda.
/** Nombre del marco cuando la instancia no configura el suyo. */
export const DEFAULT_SKILLS_FRAMEWORK = 'Habilidades'
/**
 * Marcos que esta instancia lee como habilidades: el actual
 * (NUXT_PUBLIC_SKILLS_FRAMEWORK) y los anteriores, separados por comas
 * (NUXT_PUBLIC_SKILLS_FRAMEWORKS_LEGACY), para lo ya emitido.
 */
export function skillFrameworks(config: { skillsFramework?: unknown, skillsFrameworksLegacy?: unknown }): string[] {
  const text = (value: unknown) => typeof value === 'string' ? value.trim() : ''
  return [
    text(config.skillsFramework) || DEFAULT_SKILLS_FRAMEWORK,
    ...text(config.skillsFrameworksLegacy).split(',').map(name => name.trim()).filter(Boolean),
  ]
}
// Se reconocen por su tipo (ceasn:Competency) y, si falta, por el nombre del marco.
// Los resultados de aprendizaje también pueden venir como ceasn:Competency: se excluyen por su marco.
function isSkill(a: any, frameworks: string[]) {
  return (a?.targetType === 'ceasn:Competency' && a?.targetFramework !== 'Resultados de aprendizaje')
    || frameworks.includes(a?.targetFramework)
}
export function skillsOf(alignments: any[], frameworks: string[] = [DEFAULT_SKILLS_FRAMEWORK]) {
  return alignments.filter(a => isSkill(a, frameworks)).map((a: any) => ({
    name: String(a.targetName || ''),
    result: /^Respaldada por ([^:\s]+):/.exec(a.targetDescription || '')?.[1] || '',
    support: typeof a.targetDescription === 'string' ? a.targetDescription : '',
    url: safeHttpUrl(a.targetUrl),
  })).filter(s => s.name)
}
/** Ancla estable de un resultado dentro de la página («ra-RA1»). */
export function resultAnchor(code: string) {
  return `ra-${String(code).replace(/[^\w-]/g, '')}`
}
/** Dominio que respalda la firma cuando el emisor es did:web («did:web:a.b%3A8443:x» → «a.b:8443»). */
export function didWebDomain(issuer: any) {
  const id = typeof issuer === 'string' ? issuer : issuer?.id
  if (typeof id !== 'string' || !id.startsWith('did:web:')) {
    return ''
  }
  try {
    return decodeURIComponent(id.slice(8).split(':')[0] || '')
  }
  catch {
    return ''
  }
}

export function credentialMetadata(credential: any, raw?: any, frameworks: string[] = [DEFAULT_SKILLS_FRAMEWORK]) {
  const subject = credential?.credentialSubject || {}
  const achievement = subject.achievement || raw?.achievement || {}
  const alignments = achievement.alignment || achievement.alignments || []
  return {
    subject, achievement,
    holder: subject.name || raw?.recipient?.name,
    kind: types[achievement.achievementType] || 'Credencial',
    creator: achievement.creator?.name,
    event: subject.description || subject.narrative,
    outcomes: alignments.filter((a: any) => !isSkill(a, frameworks) && (a.targetFramework === 'Resultados de aprendizaje' || a.targetType === 'ceasn:Competency')),
    skills: skillsOf(alignments, frameworks),
    levels: alignments.filter((a: any) => /Marco Nacional de Cualificaciones|Marco institucional/i.test(a.targetFramework || '')),
    otherAlignments: alignments.filter((a: any) => !isSkill(a, frameworks) && a.targetFramework !== 'Resultados de aprendizaje' && a.targetType !== 'ceasn:Competency' && !/Marco Nacional de Cualificaciones|Marco institucional/i.test(a.targetFramework || '')),
    credits: subject.creditsEarned ?? achievement.creditsAvailable,
    language: ({ es: 'Español', en: 'Inglés', fr: 'Francés', pt: 'Portugués' } as Record<string, string>)[achievement.inLanguage] || achievement.inLanguage,
    catalog: safeHttpUrl(achievement.criteria?.id || raw?.achievement?.criteria?.url),
    criteria: criteriaText(achievement.criteria?.narrative),
    fieldOfStudy: fieldOfStudyLabel(achievement.fieldOfStudy),
  }
}
export function qualificationLabel(alignment: any) {
  const label = alignment.targetName || alignment.targetCode || ''
  return label.replace(/^nivel_(\d+)(?:_(.+))?$/, (_: string, n: string, sub: string) => `Nivel ${n}${sub ? ` · ${sub}` : ''}`)
}
export function resolvedResults(credential: any) {
  const subject = credential?.credentialSubject
  return (subject?.result || []).map((result: any) => {
    const criterion = subject?.achievement?.resultDescription?.find((d: any) => d.id === result.resultDescription)
    const level = criterion?.rubricCriterionLevel?.find((l: any) => l.id === result.achievedLevel)
    return { name: criterion?.name || 'Criterio', value: level?.name || result.value || result.status || 'Sin nivel declarado', detail: level?.description }
  })
}
