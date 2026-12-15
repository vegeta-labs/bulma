// R-SIG-06, R-CLS-05.2: the person's own signed deal sheet as a PDF, the one the single download and "download all" both give.
import { EXECUTED, type Q } from './d3Core.ts'
import { renderPdf } from './pdf.ts'

/** The newest executed document for this participation as a PDF, or null when there is none. Ownership is the caller's. */
export async function signedSheetPdf(c: Q, participationId: string): Promise<Buffer | null> {
  const doc = (
    await c.query<{ document: string; document_lead: string; signed_name: string; signed_at: Date }>(
      // only an executed document, the newest of them: a deed sent and not yet signed is not one, nor does it hide one (Codex round 6)
      `SELECT document, document_lead, signed_name, signed_at FROM signature_record WHERE participation_id = $1 AND ${EXECUTED} ORDER BY signed_at DESC LIMIT 1`,
      [participationId],
    )
  ).rows[0]
  if (!doc) return null
  // the warning as it was shown, however many paragraphs, then the body: never guessed from blank lines
  const body =
    doc.document_lead && doc.document.startsWith(doc.document_lead) ? doc.document.slice(doc.document_lead.length).replace(/^\n\n/, '') : doc.document
  return renderPdf(
    [
      ...(doc.document_lead ? [{ text: doc.document_lead, bold: true, boxed: true }] : []),
      { text: body },
      { text: `Signed by ${doc.signed_name} on ${new Date(doc.signed_at).toISOString()}` },
    ],
    'Signed deal sheet',
  )
}
