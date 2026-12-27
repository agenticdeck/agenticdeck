export const LICENSE_ID = 'AGPL-3.0-or-later';
export const SOURCE_URL = 'https://github.com/agenticdeck/agenticdeck';

export const LEGAL_DOCUMENTS = [
  { id: 'license', label: 'License' },
  { id: 'notices', label: 'Third-party notices' },
] as const;

export type LegalDocumentId = (typeof LEGAL_DOCUMENTS)[number]['id'];

/** The text is part of the app's own files, so it loads without a connection. */
export async function loadLegalDocument(id: LegalDocumentId): Promise<string> {
  const texts = await import('virtual:legal-texts');
  return texts[id];
}
