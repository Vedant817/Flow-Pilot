/**
 * Indexed tenant search primitives.
 *
 * List endpoints search by *prefix* over normalized key fields
 * (`nameKey`, `emailNormalized`, `phoneKey`, …) instead of unrestricted
 * case-insensitive substring regex scans. Prefix ranges (`$gte`/`$lt`) are
 * served by compound indexes beginning with the tenant id, so response and
 * scan sizes stay bounded by the matching prefix rather than the catalog.
 */

export function searchKey(value: unknown): string {
  return typeof value === 'string' ? value.toLowerCase().trim().replace(/\s+/g, ' ') : '';
}

export function phoneKey(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\D/g, '') : '';
}

/** Range clause matching every indexed key that starts with `prefix`. */
export function prefixRangeClause(
  field: string,
  normalizedPrefix: string,
): Record<string, unknown> | null {
  if (!normalizedPrefix) return null;
  return { [field]: { $gte: normalizedPrefix, $lt: `${normalizedPrefix}\uffff` } };
}

export function buildPrefixClauses(fields: Array<{ field: string; prefix: string }>): Array<Record<string, unknown>> {
  const clauses: Array<Record<string, unknown>> = [];
  for (const { field, prefix } of fields) {
    const clause = prefixRangeClause(field, prefix);
    if (clause) clauses.push(clause);
  }
  return clauses;
}
