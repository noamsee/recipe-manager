/**
 * Recipe categories for the home screen.
 * Recipes keep the category text they were saved with, in Hebrew or English. This module decides which
 * of ten fixed groups that text belongs to, so "Salad" and "סלטים" are shown and counted together.
 * A category that the person added is the exception: its recipes are marked `ownCategory`, and it is a
 * group of its own under exactly the name they gave it. It exists as long as a recipe is in it.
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
  { id: 'passover', label: 'כשר לפסח' },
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

const OWN_PREFIX = 'own:';
const FIXED_OTHER_NAMES = ['', 'other', 'אחר'];

/** The same name typed with other spacing or letter case is the same category. */
const normalizeName = (name) => String(name ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

export const isOwnGroup = (groupId) => groupId.startsWith(OWN_PREFIX);
export const ownGroupId = (name) => OWN_PREFIX + normalizeName(name);

/** The group a recipe is shown in: a category the person added, or one of CATEGORY_GROUPS. */
export function getRecipeGroup(recipe) {
  return recipe.ownCategory ? ownGroupId(recipe.category) : getCategoryGroup(recipe.category);
}

/** The categories the person added, by name. */
export function listOwnCategories(recipes) {
  const groups = new Map();
  for (const r of recipes) {
    if (r.ownCategory && !groups.has(getRecipeGroup(r))) {
      groups.set(getRecipeGroup(r), { id: getRecipeGroup(r), label: r.category.trim() });
    }
  }
  return [...groups.values()].sort((a, b) => a.label.localeCompare(b.label, 'he'));
}

/**
 * Check a name for a category the person adds or renames.
 * @param {string} name
 * @param {Array<object>} recipes
 * @param {string | null} [currentId] The group being renamed, which may keep its name
 * @returns {string} What is wrong with the name, or '' when it can be used
 */
export function getCategoryNameError(name, recipes, currentId = null) {
  const wanted = normalizeName(name);
  if (!wanted) return 'צריך לכתוב שם לקטגוריה.';
  const isFixed = FIXED_OTHER_NAMES.includes(wanted) || CATEGORY_GROUPS.some((g) => g.label === wanted);
  const isTaken = listOwnCategories(recipes).some((g) => g.id === ownGroupId(name) && g.id !== currentId);
  return isFixed || isTaken ? 'כבר יש קטגוריה בשם הזה.' : '';
}

/**
 * Fields to save when a recipe moves into a category the person added. The category it had before is
 * kept, so that the recipe can go back to it.
 */
export function joinOwnCategory(recipe, name) {
  return {
    category: name.trim().replace(/\s+/g, ' '),
    ownCategory: true,
    previousCategory: recipe?.ownCategory ? recipe.previousCategory || null : recipe?.category || null,
  };
}

/** Fields to save when a recipe leaves a category the person added. */
export function leaveOwnCategory(recipe) {
  return { category: recipe.previousCategory || 'Other', ownCategory: false, previousCategory: null };
}

/**
 * Fields to save when the person picks a category from the list.
 * Picking the group the recipe is already in changes nothing, so its original text is kept.
 */
export function moveToGroup(recipe, groupId, recipes) {
  if (recipe && getRecipeGroup(recipe) === groupId) return {};
  const own = listOwnCategories(recipes).find((g) => g.id === groupId);
  if (own) return joinOwnCategory(recipe, own.label);
  const fixed = CATEGORY_GROUPS.find((g) => g.id === groupId);
  return { category: fixed?.label || 'Other', ownCategory: false, previousCategory: null };
}

/** Categories the app offers to add when it finds recipes that fit them. */
export const SUGGESTED_CATEGORIES = ['רטבים', 'מרינדות'];

const FINAL_LETTERS = { ך: 'כ', ם: 'מ', ן: 'נ', ף: 'פ', ץ: 'צ' };
const toWords = (text) =>
  String(text ?? '')
    .toLowerCase()
    .replace(/[ךםןףץ]/g, (letter) => FINAL_LETTERS[letter])
    .split(/[^\p{L}\p{M}'׳’]+/u)
    .filter(Boolean);
const toStem = (word) => {
  const stem = word.replace(/(יות|ימ|ות|ה|ת|s)$/, '');
  return stem.length >= 3 ? stem : word;
};

/**
 * Sauces and marinades also appear in the names of dishes made with them, such as "חצילים במרינדת דבש".
 * Only a name that is about the sauce itself counts: it opens a Hebrew name, or closes an English one.
 */
const DISH_PARTS = {
  רטב: {
    he: /^(ה?רוטב|ה?רטב|טחינה|פסטו|איולי|מיונז|ויניגרט|קטשופ|סלסה|צ['׳’]?ימיצ['׳’]?ורי)/,
    en: /^(sauces?|pesto|aioli|mayo|mayonnaise|vinaigrette|ketchup|salsa|chimichurri|dressing|tahini)$/,
  },
  מרינד: { he: /^(ה?מרינד|ה?משר(ה|ת)$)/, en: /^marinades?$/ },
};

function isAboutPart(text, part) {
  const words = toWords(text);
  if (!words.length) return false;
  if (part.he.test(words[0])) return true;
  // "Tomato sauce for pasta" is a sauce, "Chicken in tomato sauce" is not
  const end = words.findIndex((w) => /^(for|with|in|and|on)$/.test(w));
  return part.en.test(words[end < 0 ? words.length - 1 : end - 1] || '');
}

/** Recipes that fit a category by their name, or by the category text they were saved with. */
export function findRecipesByCategoryName(name, recipes) {
  const [firstWord] = toWords(name);
  if (!firstWord || firstWord.length < 2) return [];
  const stem = toStem(firstWord);
  const part = DISH_PARTS[stem === 'רוטב' || /^sauce/.test(stem) ? 'רטב' : /^marinade/.test(stem) ? 'מרינד' : stem];
  const fits = part
    ? (text) => isAboutPart(text, part)
    : (text) => toWords(text).some((word) => word.startsWith(stem));
  return recipes.filter((r) => fits(r.title) || (!r.ownCategory && fits(r.category)));
}

/** Suggested categories that do not exist yet and have recipes that fit. */
export function getCategorySuggestions(recipes) {
  return SUGGESTED_CATEGORIES.filter((name) => !getCategoryNameError(name, recipes))
    .map((name) => ({
      name,
      recipes: findRecipesByCategoryName(name, recipes).filter((r) => !r.ownCategory),
    }))
    .filter((s) => s.recipes.length > 0);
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
    const id = getRecipeGroup(r);
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  const other = CATEGORY_GROUPS.at(-1);
  return [...CATEGORY_GROUPS.slice(0, -1), ...listOwnCategories(recipes), other]
    .filter((g) => counts.has(g.id))
    .map((g) => ({ ...g, count: counts.get(g.id) }));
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
    if (!r.thumbnailDataUri || getRecipeGroup(r) !== groupId) continue;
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
