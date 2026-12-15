import { canonicalJson } from './handoff.ts'

/** HMAC-SHA256 with the instance's own key, as hex (`Keyring.hmac`). */
export type Hmac = (s: string) => string

/**
 * Codex r2 M5: one fingerprint of what a money form sent: which form, the record it was sent to, and every field it gave (a
 * field left out differs from one given), the form's own key aside. The same form sent again (a reply lost after the commit)
 * has the same fingerprint; any other detail, or the same key on another record, has another. It is kept with the record,
 * so the expiry job blanking the stored text later changes nothing. Codex r3 m1: keyed with the instance's key, kept apart
 * from its other uses and versioned, so that once the text is blanked nobody without the key can test a guess against it.
 */
export function submissionDigest(hmac: Hmac, form: string, target: string, fields: Record<string, string | bigint | undefined>): string {
  const given: Record<string, string> = {}
  for (const [k, v] of Object.entries(fields)) if (k !== 'submission_id' && v !== undefined) given[k] = String(v)
  return `hmac1:${hmac(`bulma/money-form/v1\n${canonicalJson({ form, target, fields: given })}`)}`
}
