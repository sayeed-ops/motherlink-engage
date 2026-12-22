// Account categories — owner-defined groups ("levels") an account can be put in.
//
// The catalogue lives in `accountCategories/{categoryId}` ({name, color, order});
// an account lists the ids it belongs to in `categories: string[]`. An account
// may sit in several categories, or none. Pure helpers only: shared by the
// server, the routes and the Accounts page.

export const CATEGORY_COLORS = ['blue', 'green', 'amber', 'red', 'purple', 'teal', 'pink', 'gray'] as const;
export type CategoryColor = (typeof CATEGORY_COLORS)[number];

/** Text / soft background per colour, readable on the light and dark themes. */
export const CATEGORY_SWATCH: Record<CategoryColor, { fg: string; bg: string }> = {
  blue: { fg: '#2563eb', bg: 'rgba(37, 99, 235, 0.12)' },
  green: { fg: '#16a34a', bg: 'rgba(22, 163, 74, 0.12)' },
  amber: { fg: '#b45309', bg: 'rgba(217, 119, 6, 0.14)' },
  red: { fg: '#dc2626', bg: 'rgba(220, 38, 38, 0.12)' },
  purple: { fg: '#7c3aed', bg: 'rgba(124, 58, 237, 0.12)' },
  teal: { fg: '#0d9488', bg: 'rgba(13, 148, 136, 0.12)' },
  pink: { fg: '#db2777', bg: 'rgba(219, 39, 119, 0.12)' },
  gray: { fg: '#64748b', bg: 'rgba(100, 116, 139, 0.14)' },
};

export interface AccountCategory {
  categoryId: string;
  name: string;
  color: CategoryColor;
  /** Position in the list; lower comes first. */
  order: number;
}

export const CATEGORY_NAME_MAX = 40;

export function isCategoryColor(v: unknown): v is CategoryColor {
  return typeof v === 'string' && (CATEGORY_COLORS as readonly string[]).includes(v);
}

export function cleanCategoryName(v: unknown): string {
  return String(v ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, CATEGORY_NAME_MAX);
}

/** The category ids stored on an account document (absent = none). */
export function categoriesOf(account: Record<string, unknown> | undefined): string[] {
  const v = account?.categories;
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : [];
}

/** The filter value that matches accounts in no category. */
export const UNCATEGORISED = '__none';

/**
 * Does an account pass the category filter? An empty filter passes everything;
 * otherwise the account must be in ANY of the picked categories (or, for
 * UNCATEGORISED, in none). Ids of deleted categories are ignored.
 */
export function matchesCategoryFilter(accountCats: string[], filter: string[], known: Set<string>): boolean {
  if (filter.length === 0) return true;
  const live = accountCats.filter((c) => known.has(c));
  return filter.some((f) => (f === UNCATEGORISED ? live.length === 0 : live.includes(f)));
}
