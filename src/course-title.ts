/** Quita la versión pegada al final del título ("…T4FOVer.1.0" → "…T4FO") y normaliza espacios. */
export function cleanCourseTitle(raw: string): string {
  return String(raw || '')
    .replace(/\s+/g, ' ')
    .replace(/\s*\bVer\.?\s*\d+(?:\.\d+)*\s*$/i, '')
    .replace(/(\S)Ver\.\s*\d+(?:\.\d+)*\s*$/i, '$1')
    .trim();
}
