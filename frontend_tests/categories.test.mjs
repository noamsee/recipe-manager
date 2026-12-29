import assert from 'node:assert/strict';
import test from 'node:test';
import {
  countByCategory,
  countByDietary,
  getCategoryGroup,
  getCategoryNameError,
  getRecipeGroup,
  joinOwnCategory,
  leaveOwnCategory,
  matchesDietary,
  pickCategoryPhoto,
  pickFavoritesAndRecent,
  setRecipeCategory,
  sortByTitle,
} from '../js/categories.js';

test('Hebrew and English names of a category belong to the same group', () => {
  const expected = {
    starters: ['מנות ראשונות', 'Appetizer', 'Starters', 'ממרחים'],
    salads: ['סלטים', 'סלט', 'Salad', ' salads '],
    soups: ['מרקים', 'Soup'],
    mains: ['עיקריות', 'מנה עיקרית', 'המנות העיקריות', 'Main', 'Main Course', 'Pasta', 'דגים'],
    sides: ['תוספות', 'Side', 'Side Dish'],
    baking: ['מאפים', 'לחמים', 'אפייה', 'Baking', 'Baked goods'],
    desserts: ['קינוחים', 'עוגות', 'Dessert', 'Cakes'],
    breakfast: ['ארוחת בוקר', 'Breakfast'],
    drinks: ['משקאות', 'שתייה', 'Drink'],
    other: ['Other', 'אחר', '', null, undefined, 'xyz'],
  };
  for (const [group, names] of Object.entries(expected)) {
    for (const name of names) assert.equal(getCategoryGroup(name), group, String(name));
  }
});

test('categories are counted together across languages and empty ones are left out', () => {
  const counts = countByCategory([{ category: 'Salad' }, { category: 'סלטים' }, { category: 'קינוחים' }, {}]);
  assert.deepEqual(counts.map((c) => [c.id, c.count]), [['salads', 2], ['desserts', 1], ['other', 1]]);
});

test('vegan recipes count as vegetarian and recipes with no mark are counted apart', () => {
  const recipes = [{ dietary: ['vegan'] }, { dietary: ['vegetarian', 'dairy'] }, { dietary: [] }, {}];
  const counts = Object.fromEntries(countByDietary(recipes).map((d) => [d.id, d.count]));
  assert.deepEqual(counts, { vegetarian: 2, vegan: 1, dairy: 1, UNMARKED: 2 });
  assert.equal(matchesDietary({ dietary: ['vegetarian'] }, 'vegan'), false);
});

test('a category shows the photo of its best rated recipe', () => {
  const recipes = [
    { id: 'a', category: 'Soup', thumbnailDataUri: 'A', rating: 3 },
    { id: 'b', category: 'מרקים', thumbnailDataUri: 'B', rating: 5 },
    { id: 'c', category: 'מרקים', rating: 5 },
    { id: 'd', category: 'Salad', thumbnailDataUri: 'D', rating: 5 },
  ];
  assert.equal(pickCategoryPhoto(recipes, 'soups'), 'B');
  assert.equal(pickCategoryPhoto(recipes, 'mains'), '');
});

test('favorites come before recent recipes, by the date they were added, without repeats', () => {
  const recipes = [
    { id: 'old', createdAt: { seconds: 1 }, updatedAt: { seconds: 99 } },
    { id: 'fav', rating: 5, createdAt: { seconds: 2 } },
    { id: 'new', createdAt: { seconds: 3 } },
  ];
  assert.deepEqual(pickFavoritesAndRecent(recipes).map((r) => r.id), ['fav', 'new', 'old']);
});

test('sortByTitle orders alphabetically without changing the original list', () => {
  const recipes = [{ title: 'שקשוקה' }, { title: 'בורקס' }, { title: 'חלה' }];
  assert.deepEqual(sortByTitle(recipes).map((r) => r.title), ['בורקס', 'חלה', 'שקשוקה']);
  assert.equal(recipes[0].title, 'שקשוקה');
});

test('an added category is a group of its own, shown before "אחר"', () => {
  const pasta = { id: 'p', category: 'פסטות', ownCategory: true };
  const recipes = [{ category: 'zzz' }, pasta, { category: 'פסטה' }];
  assert.deepEqual(countByCategory(recipes).map((c) => [c.label, c.count]), [['עיקריות', 1], ['פסטות', 1], ['אחר', 1]]);
});

test('a recipe goes back to its earlier category when it leaves an added one', () => {
  const soup = { id: 's', category: 'Soup' };
  const joined = { ...soup, ...joinOwnCategory(soup, ' חורף ') };
  assert.equal(getRecipeGroup(joined), 'own:חורף');
  const renamed = { ...joined, ...joinOwnCategory(joined, 'ימים קרים') };
  assert.equal(renamed.previousCategory, 'Soup');
  assert.equal(getRecipeGroup({ ...renamed, ...leaveOwnCategory(renamed) }), 'soups');
});

test('a category name must be new, but a category can keep its own name', () => {
  const recipes = [{ category: 'חגים', ownCategory: true }];
  assert.ok(getCategoryNameError('  ', recipes));
  assert.ok(getCategoryNameError('סלטים', recipes));
  assert.ok(getCategoryNameError('חגים ', recipes));
  assert.equal(getCategoryNameError('חגים', recipes, 'own:חגים'), '');
  assert.equal(getCategoryNameError('פסטות', recipes), '');
});

test('writing a category on a recipe adds it only when the name is new to the app', () => {
  const recipes = [{ category: 'פסטות', ownCategory: true }];
  assert.equal(setRecipeCategory(null, 'חגים', recipes).ownCategory, true);
  assert.equal(setRecipeCategory(null, 'פסטות', recipes).ownCategory, true);
  assert.equal(setRecipeCategory(null, 'Salad', recipes).ownCategory, false);
  assert.equal(setRecipeCategory(null, '', recipes).category, 'Other');
  assert.deepEqual(setRecipeCategory({ category: 'imported' }, 'imported', recipes), {});
});
