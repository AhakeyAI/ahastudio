/** Joins truthy class names; the caller's className goes last so it can override. */
export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}
