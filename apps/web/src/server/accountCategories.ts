import 'server-only';

import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from './admin';
import {
  CATEGORY_COLORS,
  cleanCategoryName,
  isCategoryColor,
  type AccountCategory,
  type CategoryColor,
} from '@/modules/accounts/categories';

// Account categories (see modules/accounts/categories.ts). The catalogue is read
// through GET /api/accounts/categories; membership rides on the account docs,
// which the Accounts page already reads live. All writes are server-only.

const cats = () => adminDb().collection('accountCategories');
const accounts = () => adminDb().collection('accounts');

export class CategoryError extends Error {}

function toCategory(id: string, d: Record<string, unknown>): AccountCategory {
  return {
    categoryId: id,
    name: String(d.name ?? ''),
    color: isCategoryColor(d.color) ? d.color : 'gray',
    order: Number(d.order ?? 0),
  };
}

export async function listCategories(): Promise<AccountCategory[]> {
  const snap = await cats().get();
  return snap.docs
    .map((d) => toCategory(d.id, d.data()))
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
}

async function assertNameFree(name: string, except?: string): Promise<void> {
  const taken = (await listCategories()).some(
    (c) => c.categoryId !== except && c.name.toLowerCase() === name.toLowerCase(),
  );
  if (taken) throw new CategoryError(`There is already a category called “${name}”.`);
}

export async function createCategory(rawName: unknown, rawColor: unknown): Promise<AccountCategory> {
  const name = cleanCategoryName(rawName);
  if (!name) throw new CategoryError('A category needs a name.');
  await assertNameFree(name);
  const existing = await listCategories();
  const color: CategoryColor = isCategoryColor(rawColor)
    ? rawColor
    : CATEGORY_COLORS[existing.length % CATEGORY_COLORS.length];
  const order = existing.reduce((m, c) => Math.max(m, c.order), 0) + 1;
  const ref = cats().doc();
  await ref.set({ name, color, order, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
  return { categoryId: ref.id, name, color, order };
}

export async function updateCategory(
  categoryId: string,
  patch: { name?: unknown; color?: unknown; move?: unknown },
): Promise<void> {
  const ref = cats().doc(categoryId);
  if (!(await ref.get()).exists) throw new CategoryError('No such category.');
  const out: Record<string, unknown> = {};
  if (patch.name !== undefined) {
    const name = cleanCategoryName(patch.name);
    if (!name) throw new CategoryError('A category needs a name.');
    await assertNameFree(name, categoryId);
    out.name = name;
  }
  if (patch.color !== undefined) {
    if (!isCategoryColor(patch.color)) throw new CategoryError('Unknown colour.');
    out.color = patch.color;
  }
  if (Object.keys(out).length) await ref.update({ ...out, updatedAt: FieldValue.serverTimestamp() });

  // Move one place up or down: renumber the whole list so ties can't stick.
  if (patch.move === 'up' || patch.move === 'down') {
    const list = await listCategories();
    const i = list.findIndex((c) => c.categoryId === categoryId);
    const j = patch.move === 'up' ? i - 1 : i + 1;
    if (i >= 0 && j >= 0 && j < list.length) {
      [list[i], list[j]] = [list[j], list[i]];
      const batch = adminDb().batch();
      list.forEach((c, n) => batch.update(cats().doc(c.categoryId), { order: n + 1 }));
      await batch.commit();
    }
  }
}

/** Delete a category and take it off every account that had it. */
export async function deleteCategory(categoryId: string): Promise<number> {
  const members = await accounts().where('categories', 'array-contains', categoryId).get();
  for (let i = 0; i < members.docs.length; i += 400) {
    const batch = adminDb().batch();
    for (const d of members.docs.slice(i, i + 400)) {
      batch.update(d.ref, { categories: FieldValue.arrayRemove(categoryId), updatedAt: FieldValue.serverTimestamp() });
    }
    await batch.commit();
  }
  await cats().doc(categoryId).delete();
  return members.size;
}

/** Put many accounts into a category, or take them out of it. Returns how many changed. */
export async function setMembers(categoryId: string, accountIds: unknown, action: unknown): Promise<number> {
  if (action !== 'add' && action !== 'remove') throw new CategoryError('Action must be add or remove.');
  if (!(await cats().doc(categoryId).get()).exists) throw new CategoryError('No such category.');
  const ids = [...new Set(Array.isArray(accountIds) ? accountIds.filter((x): x is string => typeof x === 'string' && !!x) : [])];
  if (!ids.length) throw new CategoryError('Pick at least one account.');
  if (ids.length > 1000) throw new CategoryError('At most 1000 accounts at a time.');

  const refs = ids.map((id) => accounts().doc(id));
  const snaps = await adminDb().getAll(...refs);
  const missing = snaps.filter((s) => !s.exists).length;
  if (missing) throw new CategoryError(`${missing} of the picked accounts no longer exist.`);

  const op = action === 'add' ? FieldValue.arrayUnion(categoryId) : FieldValue.arrayRemove(categoryId);
  for (let i = 0; i < refs.length; i += 400) {
    const batch = adminDb().batch();
    for (const ref of refs.slice(i, i + 400)) batch.update(ref, { categories: op, updatedAt: FieldValue.serverTimestamp() });
    await batch.commit();
  }
  return refs.length;
}
