/**
 * Recipe categories for the home screen.
 * Recipes keep the category text they were saved with, in Hebrew or English. This module decides which
 * of ten fixed groups that text belongs to, so "Salad" and "סלטים" are shown and counted together.
 * Pure logic with zero dependencies, 100% testable in Node and browser.
 */

export const CATEGORY_GROUPS = [
  { id: 'starters', label: 'מנות ראשונות' },
  { id: 'salads', label: 'סלטים' },
  { id: 'soups', label: 'מרקים' },
  { id: 'mains', label: 'עיקריות' },
  { id: 'sides', label: 'תוספות' },
  { id: 'baking', label: 'מאפים' },
  { id: 'desserts', label: 'קינוחים' },
  { id: 'breakfast', label: 'ארוחת בוקר' },
  { id: 'drinks', label: 'משקאות' },
  { id: 'other', label: 'אחר' },
];

export const DIETARY_FILTERS = [
  { id: 'vegetarian', label: 'צמחוני' },
  { id: 'vegan', label: 'טבעוני' },
  { id: 'gluten-free', label: 'ללא גלוטן' },
  { id: 'dairy', label: 'חלבי' },
  { id: 'meat', label: 'בשרי' },
  { id: 'parve', label: 'פרווה' },
  { id: 'UNMARKED', label: 'לא סומן' },
];

/** Beginnings of words that identify a group. The first word of the category that matches decides. */
const WORD_STARTS = {
  starters: ['ראשונ', 'פתיח', 'מתאבנ', 'ממרח', 'מטבל', 'starter', 'appeti', 'dip', 'spread', 'mezze'],
  salads: ['סלט', 'salad'],
  soups: ['מרק', 'soup', 'stock', 'broth'],
  mains: [
    'עיקרי', 'בשר', 'עוף', 'דג', 'פסט', 'תבשיל', 'צהר', 'ערב', 'main', 'entree', 'entrée', 'dinner',
    'lunch', 'pasta', 'chicken', 'beef', 'meat', 'fish', 'seafood', 'stew', 'curry',
  ],
  sides: ['תוספ', 'ירק', 'side', 'vegetable'],
  baking: ['מאפ', 'אפי', 'לחמ', 'לחם', 'חלה', 'חלות', 'פיצ', 'baking', 'baked', 'bread', 'pastr', 'pizza'],
  desserts: [
    'קינוח', 'עוג', 'מתוק', 'גליד', 'שוקולד', 'dessert', 'cake', 'cookie', 'sweet', 'ice', 'chocolate',
  ],
  breakfast: ['בוקר', 'בראנץ', 'breakfast', 'brunch'],
  drinks: ['משק', 'שתי', 'שייק', 'קוקטייל', 'drink', 'beverage', 'smoothie', 'cocktail', 'juice'],
};

const findGroup = (word) =>
  Object.keys(WORD_STARTS).find((id) => WORD_STARTS[id].some((start) => word.startsWith(start)));

/**
 * @param {string | null | undefined} category The category as saved on the recipe
 * @returns {string} The id of one of CATEGORY_GROUPS; "other" when the text is not recognized
 */
export function getCategoryGroup(category) {
  const words = String(category ?? '').toLowerCase().split(/[^\p{L}\p{M}]+/u).filter(Boolean);
  for (const word of words) {
    // Hebrew "and" / "the" are written as part of the word: "והסלטים"
    const group = findGroup(word) || findGroup(word.replace(/^ו?ה?(?=[\u05d0-\u05ea]{3})/, ''));
    if (group) return group;
  }
  return 'other';
}

/** A vegan recipe is also vegetarian, even when only "vegan" is marked. */
export function matchesDietary(recipe, dietary) {
  const marks = Array.isArray(recipe.dietary) ? recipe.dietary : [];
  if (dietary === 'UNMARKED') return marks.length === 0;
  if (dietary === 'vegetarian' && marks.includes('vegan')) return true;
  return marks.includes(dietary);
}

/** Categories that hold at least one recipe, in display order, with their recipe count. */
export function countByCategory(recipes) {
  const counts = new Map();
  for (const r of recipes) {
    const id = getCategoryGroup(r.category);
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  return CATEGORY_GROUPS.filter((g) => counts.has(g.id)).map((g) => ({ ...g, count: counts.get(g.id) }));
}

export function countByDietary(recipes) {
  return DIETARY_FILTERS.map((d) => ({
    ...d,
    count: recipes.filter((r) => matchesDietary(r, d.id)).length,
  })).filter((d) => d.count > 0);
}

/** The photo that represents a category: its best rated recipe that has one. */
export function pickCategoryPhoto(recipes, groupId) {
  let best = null;
  for (const r of recipes) {
    if (!r.thumbnailDataUri || getCategoryGroup(r.category) !== groupId) continue;
    const isBetter =
      !best ||
      (r.rating || 0) > (best.rating || 0) ||
      ((r.rating || 0) === (best.rating || 0) && r.id < best.id);
    if (isBetter) best = r;
  }
  return best?.thumbnailDataUri || '';
}

const MIN_FAVORITE_RATING = 4;

/** Best rated recipes first, then the most recently added ones, without repeats. */
export function pickFavoritesAndRecent(recipes, perKind = 6) {
  const addedAt = (r) => (r.createdAt || r.updatedAt)?.seconds || 0;
  const favorites = recipes
    .filter((r) => (r.rating || 0) >= MIN_FAVORITE_RATING)
    .sort((a, b) => b.rating - a.rating || addedAt(b) - addedAt(a))
    .slice(0, perKind);
  const chosen = new Set(favorites.map((r) => r.id));
  const recent = recipes
    .filter((r) => !chosen.has(r.id))
    .sort((a, b) => addedAt(b) - addedAt(a))
    .slice(0, perKind);
  return [...favorites, ...recent];
}

export function sortByTitle(recipes) {
  return [...recipes].sort((a, b) =>
    String(a.title || '').localeCompare(String(b.title || ''), 'he', { numeric: true })
  );
}
