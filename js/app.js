/**
 * Main SPA controller for Recipe Manager.
 */

import { logApi, subscribeApiLogs, translateRecipe } from './api.js?v=5';
import {
  DEFAULT_API_URL,
  DEFAULT_FIREBASE_CONFIG,
  getAppConfig,
  isFirebaseConfigured,
  saveAppConfig,
} from './config.js?v=5';
import { isWakeLockActive, setWakeLockEnabled } from './cook-mode.js?v=6';
import {
  downloadTextFile,
  exportRecipesToPdf,
  filterRecipesForExport,
  recipesToJson,
  recipesToMarkdown,
} from './export.js?v=6';
import {
  logoutUser,
  registerWithEmail,
  signInWithEmail,
  signInWithGoogle,
  subscribeAuth,
} from './firebase-client.js?v=5';
import {
  buildBatchQueue,
  clearAllUnparsableItems,
  deleteImportLog,
  deleteQueueItem,
  enqueueBatchItems,
  eraseQueueItemOnSuccess,
  extractRecipesFromOneNoteFile,
  formatCountdown,
  isItemReadyForRetry,
  loadUserImportLogs,
  loadUserImportQueue,
  MAX_RETRY_ATTEMPTS,
  normalizeReelUrl,
  parseWhatsAppExport,
  processBatchQueue,
  recordQueueItemFailure,
  resetQueueItemForRetry,
  runCaptionFallbackExtraction,
  runSingleReelExtraction,
  saveImportSessionLog,
} from './importer.js?v=9';
import { extractRecipesFromZip, validateZipArchive } from './zip-importer.js?v=1';
import {
  classifyQueueItems,
  computeNextStatusAndRetry,
  createAttemptRecord,
} from './import-queue-logic.js?v=5';
import {
  bulkDeleteRecipes,
  bulkUpdateRecipes,
  compressImageToDataUri,
  createOrUpdateShareLink,
  deleteRecipeById,
  fetchRecipePhotos,
  fetchUserRecipes,
  filterRecipes,
  saveRecipe,
} from './recipes.js?v=10';
import {
  CATEGORY_GROUPS,
  countByCategory,
  countByDietary,
  DIETARY_FILTERS,
  findRecipesByCategoryName,
  getCategoryNameError,
  getCategorySuggestions,
  getRecipeGroup,
  isOwnGroup,
  joinOwnCategory,
  leaveOwnCategory,
  listOwnCategories,
  moveToGroup,
  ownGroupId,
  pickCategoryPhoto,
  pickFavoritesAndRecent,
  sortByTitle,
} from './categories.js?v=3';
import { createLibraryStore } from './library-store.js?v=1';
import { recipeCache } from './recipe-cache.js?v=1';
import { computeBulkRecipeUpdates } from './bulk-utils.js?v=1';
import { applyDirection } from './rtl.js?v=5';
import {
  addShoppingItems,
  addSingleShoppingItem,
  clearCheckedShoppingItems,
  loadShoppingList,
  removeShoppingItem,
  toggleShoppingItem,
} from './shopping-list.js?v=5';

const state = {
  user: null,
  recipes: [],
  shoppingItems: [],
  activeView: 'library',
  selectedRecipeId: null,
  editingRecipeId: null,
  pendingThumbnailDataUri: '',
  savedThumbnailDataUri: '', // photo of the recipe being edited, before any change
  pendingOneNoteRecipes: [],
  pendingOneNoteUnparsed: [],
  pendingOneNoteFailed: [],
  pendingZipRecipes: [],
  filters: { search: '', category: 'ALL', language: 'ALL', dietary: 'ALL', source: 'ALL' },
  editorCategory: null, // category of the recipe or imported draft open in the editor
  editingCategoryId: null, // the category open in the category dialog; null for a new one
  categoryRecipeIds: new Set(), // recipes picked in the category dialog
  isListOpen: false, // the library shows its recipe list instead of the home
  selectedRecipeIds: new Set(),
  isBulkMode: false,
  importQueue: [],
  importLogs: [],
  isBatchRunning: false,
  isStartupLoaded: false,
};

const $ = (id) => document.getElementById(id);

function showToast(message, isError = false) {
  const toast = $('toast');
  toast.textContent = message;
  toast.className = `toast ${isError ? 'toast-error' : 'toast-ok'}`;
  toast.hidden = false;
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    toast.hidden = true;
  }, 4200);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function switchTopLevelScreen(screenId) {
  for (const id of ['auth-screen', 'app-shell']) {
    const el = $(id);
    if (el) el.hidden = id !== screenId;
  }
}

function switchView(viewName) {
  state.activeView = viewName;
  for (const name of ['library', 'detail', 'editor', 'shopping', 'import', 'settings']) {
    $(`view-${name}`).hidden = name !== viewName;
  }
  document.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.nav === viewName);
  });
  if (viewName === 'import' && state.user) {
    refreshImportQueue().catch(console.warn);
    refreshImportLogs().catch(console.warn);
  }
  if (viewName === 'settings') {
    updateExportFilterOptions();
  }
}

function updateWakeLockButton(isOn, msg = '') {
  const btn = $('wake-lock-btn');
  if (!btn) return;
  btn.dataset.active = String(isOn);
  btn.textContent = isOn ? 'Cook Mode: Screen Awake ON' : 'Cook Mode: Keep Screen Awake';
  if (msg) $('wake-lock-status').textContent = msg;
}

const library = createLibraryStore({
  cache: recipeCache,
  fetchRecipes: fetchUserRecipes,
  fetchPhotos: fetchRecipePhotos,
  onChange: showLibrary,
});

function showLibrary(recipes) {
  state.recipes = recipes;
  updateExportFilterOptions();
  renderLibrary();
  showDownloadedPhoto();
}

/** Show a photo that finished downloading while its recipe was already open. */
function showDownloadedPhoto() {
  if (state.activeView === 'detail') {
    const recipe = state.recipes.find((r) => r.id === state.selectedRecipeId);
    if (recipe) renderDetailPhoto(recipe);
  } else if (state.activeView === 'editor' && state.editingRecipeId) {
    const recipe = state.recipes.find((r) => r.id === state.editingRecipeId);
    const isUnchanged = state.pendingThumbnailDataUri === state.savedThumbnailDataUri;
    if (recipe && isUnchanged && recipe.thumbnailDataUri !== state.savedThumbnailDataUri) {
      state.savedThumbnailDataUri = recipe.thumbnailDataUri;
      state.pendingThumbnailDataUri = recipe.thumbnailDataUri;
      updatePhotoPreviewUI(recipe.thumbnailDataUri);
    }
  }
}

async function openLibrary() {
  $('recipe-grid').innerHTML = '<div class="empty-state">Loading your recipes...</div>';
  try {
    await library.open(state.user.uid);
    // A library with no recipes and no cached copy also needs its empty state
    renderLibrary();
  } catch (err) {
    if (!state.user) return;
    console.error('Failed syncing the library:', err);
    if (state.recipes.length) {
      showToast('Could not sync. Showing the recipes saved on this device.', true);
    } else {
      $('recipe-grid').innerHTML =
        '<div class="empty-state">Could not load your recipes. Check your connection and reload.</div>';
    }
  }
}

async function refreshLibrary(knownPhotos) {
  if (!state.user) return;
  await library.refresh(knownPhotos);
}

async function refreshShoppingList() {
  if (!state.user) return;
  state.shoppingItems = await loadShoppingList(state.user.uid);
  renderShoppingList();
}

const categoryLabel = (id) =>
  [...CATEGORY_GROUPS, ...listOwnCategories(state.recipes)].find((g) => g.id === id)?.label || '';
const dietaryLabel = (id) => DIETARY_FILTERS.find((d) => d.id === id)?.label || '';

const NEW_CATEGORY = 'NEW';

/** Fill a category list, with a last option that opens a text box for a new name. */
function fillCategorySelect(selectId, groupId) {
  const options = [...CATEGORY_GROUPS.slice(0, -1), ...listOwnCategories(state.recipes)];
  options.push(CATEGORY_GROUPS.at(-1), { id: NEW_CATEGORY, label: '+ קטגוריה חדשה' });
  const select = $(selectId);
  select.replaceChildren(...options.map((g) => new Option(g.label, g.id)));
  select.value = groupId;
  $(`${selectId}-new`).value = '';
  updateNewCategoryInput(selectId);
}

function updateNewCategoryInput(selectId) {
  const select = $(selectId);
  const input = $(`${selectId}-new`);
  input.hidden = select.disabled || select.value !== NEW_CATEGORY;
}

/** What is wrong with the new category typed under a category list, or ''. */
function getCategorySelectError(selectId) {
  return $(selectId).value === NEW_CATEGORY
    ? getCategoryNameError($(`${selectId}-new`).value, state.recipes)
    : '';
}

/** Fields that move a recipe to the category picked in a category list. */
function getPickedCategoryFields(selectId, recipe, recipes) {
  const groupId = $(selectId).value;
  return groupId === NEW_CATEGORY
    ? joinOwnCategory(recipe, $(`${selectId}-new`).value)
    : moveToGroup(recipe, groupId, recipes);
}

/** Show a recipe's category in the editor. An imported draft has category text but is not saved yet. */
function setEditorCategory(recipe) {
  state.editorCategory = recipe?.category
    ? { category: recipe.category, ownCategory: Boolean(recipe.ownCategory) }
    : null;
  fillCategorySelect('edit-category', state.editorCategory ? getRecipeGroup(state.editorCategory) : 'mains');
}

/** The home shows until the person picks a category, searches, filters or selects recipes. */
function isLibraryHome() {
  const { search, dietary, source } = state.filters;
  return (
    state.recipes.length > 0 &&
    !state.isListOpen &&
    !state.isBulkMode &&
    !search.trim() &&
    dietary === 'ALL' &&
    source === 'ALL'
  );
}

/** Open the recipe list on a category ('ALL' for every recipe), or on a dietary mark. */
function openLibraryList({ category = 'ALL', dietary = 'ALL' } = {}) {
  state.isListOpen = true;
  state.filters.category = category;
  state.filters.dietary = dietary;
  $('filter-dietary').value = dietary;
  renderLibrary();
  revealActiveCategory();
  window.scrollTo(0, 0);
}

function openLibraryHome() {
  state.isListOpen = false;
  state.isBulkMode = false;
  state.selectedRecipeIds.clear();
  Object.assign(state.filters, { search: '', category: 'ALL', dietary: 'ALL', source: 'ALL' });
  $('search-input').value = '';
  $('filter-dietary').value = 'ALL';
  $('filter-source').value = 'ALL';
  renderLibrary();
  window.scrollTo(0, 0);
}

function renderLibrary() {
  const isHome = isLibraryHome();
  $('library-home').hidden = !isHome;
  $('library-list').hidden = isHome || !state.recipes.length;
  $('recipe-grid').hidden = isHome;
  if (isHome) {
    $('bulk-actions-bar').hidden = true;
    renderLibraryHome();
  } else {
    renderCategoryBar();
    renderRecipeGrid();
  }
}

function recipesInChosenLanguage() {
  return filterRecipes(state.recipes, { language: state.filters.language });
}

function renderLibraryHome() {
  const home = $('library-home');
  const recipes = recipesInChosenLanguage();
  // Photos arrive one group at a time and redraw the home: keep the row where the person left it
  const rowScroll = home.querySelector('.recipe-row')?.scrollLeft || 0;

  if (!recipes.length) {
    home.innerHTML = '<div class="empty-state">אין עדיין מתכונים בשפה הזאת.</div>';
    return;
  }

  home.innerHTML = `
    <section>
      <div class="library-section-heading">
        <h2>מועדפים ואחרונים</h2>
        <button type="button" class="link-btn" data-open-all>כל המתכונים (${recipes.length})</button>
      </div>
      <div class="recipe-row"></div>
    </section>
    <section>
      <div class="library-section-heading">
        <h2>קטגוריות</h2>
        <button type="button" class="link-btn" data-new-category>+ קטגוריה חדשה</button>
      </div>
      <div class="category-suggestions"></div>
      <div class="category-tiles"></div>
    </section>
    <section>
      <div class="library-section-heading"><h2>לפי תזונה</h2></div>
      <div class="dietary-counts"></div>
    </section>
  `;
  home.querySelector('[data-open-all]').addEventListener('click', () => openLibraryList());
  home.querySelector('[data-new-category]').addEventListener('click', () => openCategoryDialog());

  const row = home.querySelector('.recipe-row');
  for (const recipe of pickFavoritesAndRecent(recipes)) row.appendChild(createHomeCard(recipe));
  row.scrollLeft = rowScroll;

  const suggestions = home.querySelector('.category-suggestions');
  for (const { name, recipes: found } of getCategorySuggestions(state.recipes)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'category-suggestion';
    btn.innerHTML = `<span>נמצאו מתכונים שמתאימים ל<strong>${escapeHtml(name)}</strong> (${found.length})</span><span class="category-suggestion-action">בדיקה והוספה</span>`;
    btn.addEventListener('click', () => openCategoryDialog(null, { name, recipes: found }));
    suggestions.appendChild(btn);
  }

  const tiles = home.querySelector('.category-tiles');
  for (const group of countByCategory(recipes)) {
    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = 'category-tile';
    tile.innerHTML = `
      <img alt="" />
      <span class="category-tile-text"><span>${escapeHtml(group.label)}</span><strong>${group.count}</strong></span>
    `;
    tile.querySelector('img').src =
      pickCategoryPhoto(recipes, group.id) || getCategoryDrawing(group.id);
    tile.addEventListener('click', () => openLibraryList({ category: group.id }));
    tiles.appendChild(tile);
  }

  const dietary = home.querySelector('.dietary-counts');
  for (const mark of countByDietary(recipes)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `pill-btn ${mark.id === 'UNMARKED' ? 'pill-btn-unmarked' : ''}`;
    btn.innerHTML = `${mark.label} <strong>${mark.count}</strong>`;
    btn.addEventListener('click', () => openLibraryList({ dietary: mark.id }));
    dietary.appendChild(btn);
  }
}

const getCategoryDrawing = (groupId) =>
  `assets/categories/${isOwnGroup(groupId) ? 'other' : groupId}.svg`;

/** The recipe's photo, or a drawing of its category. */
function getCardImage(recipe) {
  return recipe.thumbnailDataUri || getCategoryDrawing(getRecipeGroup(recipe));
}

function createHomeCard(recipe) {
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'recipe-card home-card';
  applyDirection(card, recipe.title, recipe.language);

  const img = document.createElement('img');
  img.className = 'card-thumb';
  img.alt = '';
  img.src = getCardImage(recipe);

  const title = document.createElement('span');
  title.className = 'home-card-title';
  title.textContent = recipe.title;

  card.append(img, title);
  if (recipe.rating) {
    const stars = document.createElement('span');
    stars.className = 'stars';
    stars.textContent = '★'.repeat(recipe.rating);
    stars.setAttribute('aria-label', `דירוג ${recipe.rating} מתוך 5`);
    stars.setAttribute('role', 'img');
    card.appendChild(stars);
  }
  card.addEventListener('click', () => openRecipeDetail(recipe.id));
  return card;
}

function renderCategoryBar() {
  const bar = $('category-bar');
  const recipes = recipesInChosenLanguage();
  // A category the person added is gone once its last recipe left it
  if (isOwnGroup(state.filters.category) && !categoryLabel(state.filters.category)) {
    state.filters.category = 'ALL';
  }
  const active = state.filters.category;
  const barScroll = bar.scrollLeft;
  const groups = [{ id: 'ALL', label: 'הכול', count: recipes.length }, ...countByCategory(recipes)];
  // Keep the open category in the bar after its last recipe moved elsewhere
  if (!groups.some((g) => g.id === active)) {
    groups.push({ id: active, label: categoryLabel(active), count: 0 });
  }

  bar.innerHTML = '';
  for (const group of groups) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pill-btn';
    btn.setAttribute('aria-pressed', String(group.id === active));
    btn.innerHTML = `${escapeHtml(group.label)} <strong>${group.count}</strong>`;
    btn.addEventListener('click', () => {
      state.isListOpen = true;
      state.filters.category = group.id;
      renderLibrary();
      revealActiveCategory();
    });
    bar.appendChild(btn);
  }
  bar.scrollLeft = barScroll;
}

function revealActiveCategory() {
  const bar = $('category-bar');
  const active = bar.querySelector('[aria-pressed="true"]');
  if (!active) return;
  const barBox = bar.getBoundingClientRect();
  const box = active.getBoundingClientRect();
  bar.scrollLeft += box.left + box.width / 2 - (barBox.left + barBox.width / 2);
}

/**
 * Add a category, or edit one that the person added: its name and the recipes in it.
 * A suggestion opens a new category with its name and recipes already filled in.
 */
function openCategoryDialog(groupId = null, suggestion = null) {
  const label = groupId ? categoryLabel(groupId) : suggestion?.name || '';
  state.editingCategoryId = groupId;
  state.categoryRecipeIds = new Set(
    (suggestion?.recipes || state.recipes.filter((r) => groupId && getRecipeGroup(r) === groupId)).map(
      (r) => r.id
    )
  );
  $('category-dialog-title').textContent = groupId ? 'עריכת קטגוריה' : 'קטגוריה חדשה';
  $('category-name').value = label;
  $('category-recipe-search').value = '';
  $('category-error').textContent = '';
  $('category-remove-btn').hidden = !groupId;
  // The recipes already in the category come first. The order stays while the person picks.
  const inside = state.recipes.filter((r) => state.categoryRecipeIds.has(r.id));
  const outside = state.recipes.filter((r) => !state.categoryRecipeIds.has(r.id));
  renderCategoryRecipes([...sortByTitle(inside), ...sortByTitle(outside)]);
  updateCategoryMatches();
  $('category-dialog').showModal();
}

function renderCategoryRecipes(recipes) {
  $('category-recipes').replaceChildren(
    ...recipes.map((recipe) => {
      const row = document.createElement('label');
      row.className = 'category-recipe';
      row.dataset.search = recipe.title.toLowerCase();
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = state.categoryRecipeIds.has(recipe.id);
      box.addEventListener('change', () => {
        if (box.checked) state.categoryRecipeIds.add(recipe.id);
        else state.categoryRecipeIds.delete(recipe.id);
        updateCategoryPickedCount();
      });
      const title = document.createElement('span');
      title.dir = 'auto';
      title.textContent = recipe.title;
      const current = document.createElement('small');
      current.className = 'muted';
      current.textContent = categoryLabel(getRecipeGroup(recipe));
      row.append(box, title, current);
      return row;
    })
  );
  updateCategoryPickedCount();
}

/** Recipes that fit the name in the dialog and are not picked yet. */
function getUnpickedMatches() {
  return findRecipesByCategoryName($('category-name').value, state.recipes).filter(
    (r) => !state.categoryRecipeIds.has(r.id)
  );
}

function updateCategoryMatches() {
  const count = getUnpickedMatches().length;
  $('category-match-btn').hidden = !count;
  $('category-match-btn').textContent = `סימון מתכונים שמתאימים לפי השם (${count})`;
}

function pickCategoryMatches() {
  const matches = getUnpickedMatches();
  matches.forEach((r) => state.categoryRecipeIds.add(r.id));
  const picked = state.recipes.filter((r) => state.categoryRecipeIds.has(r.id));
  const others = state.recipes.filter((r) => !state.categoryRecipeIds.has(r.id));
  $('category-recipe-search').value = '';
  renderCategoryRecipes([...sortByTitle(picked), ...sortByTitle(others)]);
  $('category-recipes').scrollTop = 0;
}

function updateCategoryPickedCount() {
  updateCategoryMatches();
  $('category-error').textContent = '';
  $('category-picked-count').textContent = `נבחרו ${state.categoryRecipeIds.size} מתכונים`;
}

/** Save category fields on several recipes, then show the result. */
async function saveCategoryChanges(changes) {
  const buttons = $('category-dialog').querySelectorAll('button');
  buttons.forEach((b) => (b.disabled = true));
  try {
    await Promise.all(
      changes.map(([recipe, fields]) => bulkUpdateRecipes(state.user.uid, [recipe.id], fields))
    );
    $('category-dialog').close();
    return true;
  } catch (err) {
    console.error('Failed to save the category:', err);
    $('category-error').textContent = 'השמירה לא הושלמה. בדקו את החיבור ונסו שוב.';
    return false;
  } finally {
    buttons.forEach((b) => (b.disabled = false));
    await refreshLibrary().catch(console.warn);
  }
}

async function submitCategoryDialog() {
  const groupId = state.editingCategoryId;
  const name = $('category-name').value;
  const picked = state.categoryRecipeIds;
  const error =
    getCategoryNameError(name, state.recipes, groupId) ||
    (picked.size ? '' : 'צריך לבחור לפחות מתכון אחד.');
  $('category-error').textContent = error;
  if (error) return;

  const changes = [];
  for (const recipe of state.recipes) {
    const isInside = Boolean(groupId) && getRecipeGroup(recipe) === groupId;
    if (picked.has(recipe.id)) {
      const fields = joinOwnCategory(recipe, name);
      if (!isInside || fields.category !== recipe.category) changes.push([recipe, fields]);
    } else if (isInside) {
      changes.push([recipe, leaveOwnCategory(recipe)]);
    }
  }
  if (await saveCategoryChanges(changes)) {
    openLibraryList({ category: ownGroupId(name) });
    showToast('הקטגוריה נשמרה.');
  }
}

async function removeOwnCategory() {
  const groupId = state.editingCategoryId;
  const inside = state.recipes.filter((r) => getRecipeGroup(r) === groupId);
  const message = `להסיר את הקטגוריה "${categoryLabel(groupId)}"? המתכונים לא יימחקו, ויחזרו לקטגוריה הקודמת שלהם.`;
  if (!confirm(message)) return;
  if (await saveCategoryChanges(inside.map((r) => [r, leaveOwnCategory(r)]))) {
    openLibraryHome();
    showToast('הקטגוריה הוסרה.');
  }
}

function libraryListTitle() {
  const { search, category, dietary } = state.filters;
  if (category !== 'ALL') return categoryLabel(category);
  if (search.trim()) return 'תוצאות חיפוש';
  if (dietary !== 'ALL') return dietaryLabel(dietary);
  return 'כל המתכונים';
}

/** The recipes in the list: a category is sorted by name, anything wider shows the newest first. */
function getVisibleRecipes() {
  const visible = filterRecipes(state.recipes, state.filters);
  return state.filters.category === 'ALL' ? visible : sortByTitle(visible);
}

function toggleRecipeSelection(id) {
  if (state.selectedRecipeIds.has(id)) {
    state.selectedRecipeIds.delete(id);
  } else {
    state.selectedRecipeIds.add(id);
  }
  if (state.selectedRecipeIds.size > 0) {
    state.isBulkMode = true;
  }
  renderLibrary();
}

function renderRecipeGrid() {
  const grid = $('recipe-grid');
  const visible = getVisibleRecipes();
  const countEl = $('recipe-count');
  if (countEl) {
    countEl.textContent = `${visible.length} מתוך ${state.recipes.length} מתכונים`;
  }

  $('library-list-title').textContent = libraryListTitle();
  $('category-edit-btn').hidden = !isOwnGroup(state.filters.category);

  // Update bulk toolbar & actions bar
  const bulkBar = $('bulk-actions-bar');
  const bulkSelectedCount = $('bulk-selected-count');
  const bulkToggleBtn = $('bulk-mode-toggle-btn');
  const selectedCount = state.selectedRecipeIds.size;

  if (bulkToggleBtn) {
    bulkToggleBtn.textContent = state.isBulkMode ? 'סיום בחירה' : '☑️ בחירת מתכונים';
    bulkToggleBtn.classList.toggle('btn-primary', state.isBulkMode);
    bulkToggleBtn.classList.toggle('btn-secondary', !state.isBulkMode);
  }

  if (bulkBar) {
    bulkBar.hidden = !state.isBulkMode && selectedCount === 0;
  }
  if (bulkSelectedCount) {
    bulkSelectedCount.textContent = `${selectedCount} selected`;
  }

  if (!visible.length) {
    grid.innerHTML =
      '<div class="empty-state">No matching recipes yet. Add a Reel link, import from WhatsApp/OneNote, or create one manually.</div>';
    return;
  }

  grid.innerHTML = '';
  for (const recipe of visible) {
    const isSelected = state.selectedRecipeIds.has(recipe.id);
    const card = document.createElement('article');
    card.className = `recipe-card ${isSelected ? 'selected' : ''}`;
    applyDirection(card, recipe.title, recipe.language);

    const isHebrew = recipe.language === 'he';

    const source = recipe.source || (recipe.sourceUrl ? 'Reel' : (recipe.tags?.includes('OneNote') ? 'OneNote' : 'Manual'));
    const stars = recipe.rating ? '★'.repeat(recipe.rating) + '☆'.repeat(5 - recipe.rating) : '';
    const chips = [
      `<span class="chip chip-extra chip-source chip-source-${source.toLowerCase()}">${escapeHtml(source)}</span>`,
      recipe.category ? `<span class="chip chip-extra">${escapeHtml(recipe.category)}</span>` : '',
      `<span class="chip chip-extra">${isHebrew ? 'עברית' : 'EN'}</span>`,
      ...(recipe.dietary || [])
        .slice(0, 2)
        .map((c) => `<span class="chip">${escapeHtml((isHebrew && dietaryLabel(c)) || c)}</span>`),
    ]
      .filter(Boolean)
      .join('');

    card.innerHTML = `
      <div class="card-select-overlay" ${!state.isBulkMode && selectedCount === 0 ? 'style="display: none;"' : ''}>
        <input type="checkbox" class="card-select-check" data-id="${recipe.id}" ${isSelected ? 'checked' : ''} aria-label="Select recipe" />
      </div>
      <img class="card-thumb" alt="" loading="lazy" />
      <div class="card-body">
        <h3>${escapeHtml(recipe.title)}</h3>
        <div class="chip-row">${chips}</div>
        <div class="card-meta">
          <span>${(recipe.ingredients || []).length} ${isHebrew ? 'מצרכים' : 'ingredients'}</span>
          ${stars ? `<span class="stars">${stars}</span>` : ''}
        </div>
      </div>
    `;

    card.querySelector('.card-thumb').src = getCardImage(recipe);

    card.addEventListener('click', (e) => {
      // If clicking directly on or inside the select checkbox
      if (e.target.classList.contains('card-select-check')) {
        toggleRecipeSelection(recipe.id);
        return;
      }
      // If in bulk selection mode, clicking anywhere on card toggles selection
      if (state.isBulkMode || state.selectedRecipeIds.size > 0) {
        toggleRecipeSelection(recipe.id);
        return;
      }
      // Otherwise, open detail
      openRecipeDetail(recipe.id);
    });

    grid.appendChild(card);
  }
}

function renderDetailPhoto(recipe) {
  const container = $('detail-content');
  let img = container.querySelector('.detail-hero-img');
  if (!recipe.thumbnailDataUri) {
    img?.remove();
    return;
  }
  if (!img) {
    img = document.createElement('img');
    img.className = 'detail-hero-img';
    container.prepend(img);
  }
  if (img.src !== recipe.thumbnailDataUri) img.src = recipe.thumbnailDataUri;
  img.alt = recipe.title;
}

function openRecipeDetail(recipeId) {
  const recipe = state.recipes.find((r) => r.id === recipeId);
  if (!recipe) return;
  state.selectedRecipeId = recipeId;
  switchView('detail');

  const container = $('detail-content');
  container.innerHTML = '';
  applyDirection(container, recipe.title, recipe.language);

  renderDetailPhoto(recipe);

  const titleEl = document.createElement('h2');
  titleEl.textContent = recipe.title;
  container.appendChild(titleEl);

  const metaRow = document.createElement('div');
  metaRow.className = 'chip-row';
  const source = recipe.source || (recipe.sourceUrl ? 'Reel' : (recipe.tags?.includes('OneNote') ? 'OneNote' : 'Manual'));
  const metaChips = [
    `Source: ${source}`,
    recipe.category,
    recipe.language === 'he' ? 'עברית (RTL)' : 'English (LTR)',
    recipe.servings ? `${recipe.servings} servings` : '',
    recipe.prepTimeMinutes ? `Prep ${recipe.prepTimeMinutes}m` : '',
    recipe.cookTimeMinutes ? `Cook ${recipe.cookTimeMinutes}m` : '',
    ...(recipe.dietary || []),
    ...(recipe.tags || []),
  ].filter(Boolean);
  for (const label of metaChips) {
    const span = document.createElement('span');
    span.className = label.startsWith('Source:') ? `chip chip-source chip-source-${source.toLowerCase()}` : 'chip';
    span.textContent = label;
    metaRow.appendChild(span);
  }
  container.appendChild(metaRow);

  // Rating widget
  const ratingBar = document.createElement('div');
  ratingBar.className = 'rating-bar';
  ratingBar.innerHTML = '<span>Rating:</span>';
  for (let star = 1; star <= 5; star += 1) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `star-btn ${star <= (recipe.rating || 0) ? 'filled' : ''}`;
    btn.textContent = star <= (recipe.rating || 0) ? '★' : '☆';
    btn.title = `Rate ${star} stars`;
    btn.addEventListener('click', async () => {
      await bulkUpdateRecipes(state.user.uid, [recipe.id], { rating: star });
      await refreshLibrary();
      openRecipeDetail(recipe.id);
    });
    ratingBar.appendChild(btn);
  }
  container.appendChild(ratingBar);

  if (recipe.sourceUrl) {
    const srcLink = document.createElement('a');
    srcLink.href = recipe.sourceUrl;
    srcLink.target = '_blank';
    srcLink.rel = 'noopener noreferrer';
    srcLink.className = 'source-link';
    srcLink.textContent = `Original Source: ${recipe.sourceUrl}`;
    container.appendChild(srcLink);
  }

  const translateBtn = $('detail-translate-btn');
  const nextLang = recipe.language === 'he' ? 'en' : 'he';
  translateBtn.textContent = nextLang === 'he' ? 'Translate to Hebrew (עברית)' : 'Translate to English';

  // Ingredients checklist
  const ingTitle = document.createElement('h3');
  ingTitle.textContent = recipe.language === 'he' ? 'מצרכים' : 'Ingredients';
  container.appendChild(ingTitle);

  const ingList = document.createElement('ul');
  ingList.className = 'checklist';
  for (const ing of recipe.ingredients || []) {
    const li = document.createElement('li');
    const label = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    const text = [ing.amount, ing.unit, ing.name].filter(Boolean).join(' ');
    const span = document.createElement('span');
    span.textContent = ing.group ? `[${ing.group}] ${text}` : text;
    applyDirection(li, text, recipe.language);
    label.append(cb, span);
    li.appendChild(label);
    ingList.appendChild(li);
  }
  container.appendChild(ingList);

  // Steps checklist
  const stepTitle = document.createElement('h3');
  stepTitle.textContent = recipe.language === 'he' ? 'אופן הכנה' : 'Instructions';
  container.appendChild(stepTitle);

  const stepList = document.createElement('ol');
  stepList.className = 'checklist steps-list';
  for (const step of recipe.steps || []) {
    const li = document.createElement('li');
    const label = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    const span = document.createElement('span');
    span.textContent = step;
    applyDirection(li, step, recipe.language);
    label.append(cb, span);
    li.appendChild(label);
    stepList.appendChild(li);
  }
  container.appendChild(stepList);

  if (recipe.notes) {
    const notesTitle = document.createElement('h3');
    notesTitle.textContent = 'Personal Notes';
    const notesEl = document.createElement('p');
    notesEl.className = 'recipe-notes';
    notesEl.textContent = recipe.notes;
    applyDirection(notesEl, recipe.notes, recipe.language);
    container.append(notesTitle, notesEl);
  }
}

function updatePhotoPreviewUI(dataUri = '') {
  const preview = $('edit-thumb-preview');
  const container = $('edit-thumb-container');
  const removeBtn = $('edit-thumb-remove-btn');
  const fileInput = $('edit-thumb-file');
  const pasteBox = $('edit-photo-pastebox');
  const urlInput = $('edit-thumb-url-input');

  if (dataUri) {
    if (preview) {
      preview.src = dataUri;
    }
    if (container) container.hidden = false;
    if (removeBtn) removeBtn.hidden = false;
    if (pasteBox) {
      pasteBox.innerHTML =
        '<span class="pastebox-placeholder">📷 <strong>Picture attached.</strong> Right-click here &amp; Paste (or Ctrl+V) to replace</span>';
    }
  } else {
    if (preview) {
      preview.src = '';
    }
    if (container) container.hidden = true;
    if (removeBtn) removeBtn.hidden = true;
    if (fileInput) fileInput.value = '';
    if (urlInput) urlInput.value = '';
    if (pasteBox) {
      pasteBox.innerHTML =
        '<span class="pastebox-placeholder">📋 <strong>Click or Right-Click here and select &quot;Paste&quot;</strong> (or press <strong>Ctrl+V</strong>)</span>';
    }
  }
}

function openRecipeEditor(recipe = null) {
  state.editingRecipeId = recipe?.id || null;
  state.savedThumbnailDataUri = recipe?.thumbnailDataUri || '';
  state.pendingThumbnailDataUri = state.savedThumbnailDataUri;
  switchView('editor');

  $('editor-heading').textContent = recipe ? 'Edit Recipe' : 'New Recipe';
  $('edit-title').value = recipe?.title || '';
  $('edit-language').value = recipe?.language || 'en';
  setEditorCategory(recipe);
  if ($('edit-source')) {
    $('edit-source').value = recipe?.source || 'Manual';
  }
  $('edit-servings').value = recipe?.servings ?? '';
  $('edit-prep').value = recipe?.prepTimeMinutes ?? '';
  $('edit-cook').value = recipe?.cookTimeMinutes ?? '';
  $('edit-source-url').value = recipe?.sourceUrl || '';
  $('edit-tags').value = (recipe?.tags || []).join(', ');
  $('edit-notes').value = recipe?.notes || '';

  const dietarySet = new Set(recipe?.dietary || []);
  document.querySelectorAll('input[name="edit-dietary"]').forEach((cb) => {
    cb.checked = dietarySet.has(cb.value);
  });

  $('edit-ingredients').value = (recipe?.ingredients || [])
    .map((i) => [i.amount, i.unit, i.name].filter(Boolean).join(' '))
    .join('\n');
  $('edit-steps').value = (recipe?.steps || []).join('\n');

  updatePhotoPreviewUI(state.pendingThumbnailDataUri);
}

function parseIngredientLine(line) {
  const trimmed = line.trim();
  const match = trimmed.match(/^([\d./¼½¾⅓⅔-]+(?:\s*-\s*[\d./]+)?)\s+(\S+)\s+(.+)$/);
  if (match) {
    return { amount: match[1], unit: match[2], name: match[3], group: '' };
  }
  const numOnly = trimmed.match(/^([\d./¼½¾⅓⅔-]+)\s+(.+)$/);
  if (numOnly) {
    return { amount: numOnly[1], unit: '', name: numOnly[2], group: '' };
  }
  return { amount: '', unit: '', name: trimmed, group: '' };
}

function renderShoppingList() {
  const ul = $('shopping-items');
  ul.innerHTML = '';
  if (!state.shoppingItems.length) {
    ul.innerHTML = '<li class="empty-state">Your supermarket shopping list is empty.</li>';
    return;
  }

  for (const item of state.shoppingItems) {
    const li = document.createElement('li');
    li.className = `shopping-item ${item.checked ? 'is-checked' : ''}`;
    applyDirection(li, item.text);

    const label = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = Boolean(item.checked);
    cb.addEventListener('change', async () => {
      await toggleShoppingItem(item.id, cb.checked);
      await refreshShoppingList();
    });

    const textWrap = document.createElement('span');
    textWrap.textContent = item.recipeTitle ? `${item.text} (${item.recipeTitle})` : item.text;
    label.append(cb, textWrap);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn-ghost btn-sm';
    delBtn.textContent = '×';
    delBtn.addEventListener('click', async () => {
      await removeShoppingItem(item.id);
      await refreshShoppingList();
    });

    li.append(label, delBtn);
    ul.appendChild(li);
  }
}

function renderOneNotePreview() {
  const container = $('onenote-preview-list');
  const previewCard = $('onenote-preview-card');
  const countEl = $('onenote-preview-count');
  const saveBtn = $('onenote-save-btn');
  const unparsedCard = $('onenote-unparsed-card');
  const unparsedList = $('onenote-unparsed-list');
  const failedCard = $('onenote-failed-card');
  const failedList = $('onenote-failed-list');

  // 1. Parsed candidate recipes
  if (container) container.innerHTML = '';
  const recipes = state.pendingOneNoteRecipes || [];
  if (previewCard) previewCard.hidden = recipes.length === 0;
  if (saveBtn) saveBtn.hidden = recipes.length === 0;
  if (countEl) countEl.textContent = `Parsed Recipes (${recipes.length})`;

  if (container && recipes.length > 0) {
    recipes.forEach((recipe, idx) => {
      const card = document.createElement('div');
      card.className = 'onenote-pick-card';
      applyDirection(card, recipe.title, recipe.language);

      const dietaryChips = (recipe.dietary || [])
        .map((d) => `<span class="chip chip-dietary">${escapeHtml(d)}</span>`)
        .join(' ');

      card.innerHTML = `
        <input type="checkbox" class="onenote-pick" data-idx="${idx}" checked />
        <div class="stack" style="gap: 0.25rem; flex: 1;">
          <div class="row between">
            <strong>${escapeHtml(recipe.title)}</strong>
            <div class="row">
              <span class="chip">${escapeHtml(recipe.language || 'en')}</span>
              <span class="chip">${escapeHtml(recipe.category || 'Other')}</span>
            </div>
          </div>
          <div class="muted small">
            ${(recipe.ingredients || []).length} ingredients &bull; ${(recipe.steps || []).length} steps
            ${dietaryChips ? `&bull; ${dietaryChips}` : ''}
          </div>
        </div>
      `;
      container.appendChild(card);
    });
    updateOneNoteSaveBtnText();
  }

  // 2. Unparsed / Incomplete sections
  const unparsed = state.pendingOneNoteUnparsed || [];
  if (unparsedCard) unparsedCard.hidden = unparsed.length === 0;
  if (unparsedList) {
    unparsedList.innerHTML = '';
    unparsed.forEach((item, idx) => {
      const card = document.createElement('div');
      card.className = 'queue-item-card';
      card.style.borderColor = '#f59e0b';
      card.style.background = '#fffbeb';

      card.innerHTML = `
        <div class="queue-item-header">
          <strong>${escapeHtml(item.title || 'Untitled note')}</strong>
          <span class="chip chip-cooldown">${escapeHtml(item.reason || 'Incomplete')}</span>
        </div>
        ${item.rawText ? `<div class="queue-error-preview" style="color: #92400e; background: rgba(245,158,11,0.1);">${escapeHtml(item.rawText.slice(0, 250))}...</div>` : ''}
        <div class="queue-actions">
          <button type="button" class="btn-primary btn-sm" data-action="manual-review" data-idx="${idx}">Review &amp; Add Manually</button>
          <button type="button" class="btn-ghost btn-sm" data-action="dismiss-unparsed" data-idx="${idx}">Dismiss</button>
        </div>
      `;

      card.querySelector('[data-action="manual-review"]')?.addEventListener('click', () => {
        openManualEditorWithCandidate(item);
        state.pendingOneNoteUnparsed.splice(idx, 1);
        renderOneNotePreview();
      });

      card.querySelector('[data-action="dismiss-unparsed"]')?.addEventListener('click', () => {
        state.pendingOneNoteUnparsed.splice(idx, 1);
        renderOneNotePreview();
      });

      unparsedList.appendChild(card);
    });
  }

  // 3. Failed to save items
  const failed = state.pendingOneNoteFailed || [];
  if (failedCard) failedCard.hidden = failed.length === 0;
  if (failedList) {
    failedList.innerHTML = '';
    failed.forEach((item, idx) => {
      const card = document.createElement('div');
      card.className = 'queue-item-card unparsable';
      card.innerHTML = `
        <div class="queue-item-header">
          <strong>${escapeHtml(item.title || 'Untitled recipe')}</strong>
          <span class="chip chip-unparsable">Save Failed</span>
        </div>
        <div class="queue-error-preview">${escapeHtml(item.error || 'Failed saving to library')}</div>
        <div class="queue-actions">
          <button type="button" class="btn-primary btn-sm" data-action="manual-review-failed" data-idx="${idx}">Review &amp; Add Manually</button>
          <button type="button" class="btn-ghost btn-sm" data-action="dismiss-failed" data-idx="${idx}">Dismiss</button>
        </div>
      `;

      card.querySelector('[data-action="manual-review-failed"]')?.addEventListener('click', () => {
        openManualEditorWithCandidate(item.recipe || item);
        state.pendingOneNoteFailed.splice(idx, 1);
        renderOneNotePreview();
      });

      card.querySelector('[data-action="dismiss-failed"]')?.addEventListener('click', () => {
        state.pendingOneNoteFailed.splice(idx, 1);
        renderOneNotePreview();
      });

      failedList.appendChild(card);
    });
  }
}

function updateOneNoteSaveBtnText() {
  const checked = document.querySelectorAll('.onenote-pick:checked').length;
  const btn = $('onenote-save-btn');
  if (btn) btn.textContent = `Import Selected Recipes (${checked})`;
}

function updateZipSaveBtnText() {
  const checked = document.querySelectorAll('.zip-pick:checked').length;
  const btn = $('zip-save-btn');
  if (btn) {
    btn.textContent = `Import Selected Recipes (${checked})`;
    btn.disabled = checked === 0;
  }
}

function renderZipPreview() {
  const container = $('zip-preview-list');
  const previewCard = $('zip-preview-card');
  const countEl = $('zip-preview-count');
  const saveBtn = $('zip-save-btn');

  if (container) container.innerHTML = '';
  const recipes = state.pendingZipRecipes || [];
  if (previewCard) previewCard.hidden = recipes.length === 0;
  if (saveBtn) saveBtn.hidden = recipes.length === 0;
  if (countEl) countEl.textContent = `Archive Recipes (${recipes.length})`;

  if (container && recipes.length > 0) {
    recipes.forEach((recipe, idx) => {
      const card = document.createElement('div');
      card.className = 'zip-pick-card';
      applyDirection(card, recipe.title, recipe.language);

      const thumbHtml = recipe.thumbnailDataUri
        ? `<img src="${escapeHtml(recipe.thumbnailDataUri)}" class="zip-card-thumb" alt="Thumbnail" />`
        : `<div class="zip-card-thumb-placeholder">${recipe.language === 'he' ? '🍲' : '🍽️'}</div>`;

      const dietaryChips = (recipe.dietary || [])
        .map((d) => `<span class="chip chip-dietary">${escapeHtml(d)}</span>`)
        .join(' ');

      card.innerHTML = `
        <input type="checkbox" class="zip-pick" data-idx="${idx}" checked />
        ${thumbHtml}
        <div class="stack" style="gap: 0.25rem; flex: 1;">
          <div class="row between">
            <strong>${escapeHtml(recipe.title)}</strong>
            <div class="row">
              <span class="chip">${escapeHtml(recipe.language || 'he')}</span>
              <span class="chip">${escapeHtml(recipe.category || 'Other')}</span>
              ${recipe.servings ? `<span class="chip">${recipe.servings} מנות</span>` : ''}
            </div>
          </div>
          <div class="muted small">
            ${(recipe.ingredients || []).length} ingredients &bull; ${(recipe.steps || []).length} steps
            ${recipe.hasThumbnail ? '&bull; 📷 Photo' : ''}
            ${dietaryChips ? `&bull; ${dietaryChips}` : ''}
          </div>
        </div>
      `;
      container.appendChild(card);
    });
    updateZipSaveBtnText();
  }
}

function openManualEditorWithCandidate(candidate) {
  state.editingRecipeId = null;
  state.selectedRecipeId = null;
  state.pendingThumbnailDataUri = '';

  $('editor-heading').textContent = 'Review & Add Recipe Manually';
  $('edit-title').value = candidate.title || '';
  $('edit-language').value = candidate.language === 'he' ? 'he' : 'en';
  setEditorCategory(candidate);
  $('edit-servings').value = candidate.servings || '';
  $('edit-prep').value = candidate.prepTimeMinutes || '';
  $('edit-cook').value = candidate.cookTimeMinutes || '';
  $('edit-source-url').value = candidate.sourceUrl || '';
  $('edit-tags').value = Array.isArray(candidate.tags) ? candidate.tags.join(', ') : '';

  // Dietary
  document.querySelectorAll('input[name="edit-dietary"]').forEach((cb) => {
    cb.checked = Array.isArray(candidate.dietary) && candidate.dietary.includes(cb.value);
  });

  // Ingredients & steps
  const ingText = (candidate.ingredients || [])
    .map((i) => {
      if (typeof i === 'string') return i;
      const qty = [i.amount, i.unit].filter(Boolean).join(' ');
      return `${qty ? `${qty} ` : ''}${i.name || ''}`.trim();
    })
    .filter(Boolean)
    .join('\n');
  $('edit-ingredients').value = ingText;

  const stepText = Array.isArray(candidate.steps)
    ? candidate.steps.join('\n')
    : '';
  $('edit-steps').value = stepText;

  $('edit-notes').value = candidate.notes || candidate.rawText || candidate.reason || '';

  if ($('edit-source')) {
    $('edit-source').value = 'OneNote';
  }

  updatePhotoPreviewUI(candidate.thumbnailDataUri || '');

  switchView('editor');
  window.scrollTo({ top: 0, behavior: 'smooth' });
  showToast('Recipe pre-filled in editor. Review ingredients and click Save Recipe.');
}

function getExportFilters() {
  return {
    category: $('export-filter-category')?.value || 'ALL',
    dietary: $('export-filter-dietary')?.value || 'ALL',
    tag: $('export-filter-tag')?.value || 'ALL',
    language: $('export-filter-language')?.value || 'ALL',
  };
}

function updateExportFilterOptions() {
  const catSelect = $('export-filter-category');
  const tagSelect = $('export-filter-tag');
  if (!catSelect || !tagSelect) return;

  const currentCat = catSelect.value;
  const currentTag = tagSelect.value;

  const categories = new Set();
  const tags = new Set();
  (state.recipes || []).forEach((r) => {
    if (r.category && r.category.trim()) categories.add(r.category.trim());
    if (Array.isArray(r.tags)) {
      r.tags.forEach((t) => {
        if (t && t.trim()) tags.add(t.trim());
      });
    }
  });

  catSelect.innerHTML = '<option value="ALL">All Categories</option>';
  Array.from(categories).sort().forEach((cat) => {
    const opt = document.createElement('option');
    opt.value = cat;
    opt.textContent = cat;
    catSelect.appendChild(opt);
  });
  catSelect.value = categories.has(currentCat) ? currentCat : 'ALL';

  tagSelect.innerHTML = '<option value="ALL">All Tags</option>';
  Array.from(tags).sort().forEach((t) => {
    const opt = document.createElement('option');
    opt.value = t;
    opt.textContent = `#${t}`;
    tagSelect.appendChild(opt);
  });
  tagSelect.value = tags.has(currentTag) ? currentTag : 'ALL';

  updateExportMatchCount();
}

function updateExportMatchCount() {
  const matches = filterRecipesForExport(state.recipes, getExportFilters());
  const countEl = $('export-match-count');
  if (countEl) {
    countEl.textContent = `Matching recipes to export: ${matches.length} (out of ${state.recipes.length} total in library)`;
  }
}

// --- Persistent Batch Import Queue & Attempt Logs ---

function switchBatchSubtab(targetSubtab) {
  document.querySelectorAll('[data-batch-subtab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.batchSubtab === targetSubtab);
  });
  for (const p of ['new-batch', 'active-queue', 'unparsable', 'past-logs']) {
    const pane = $(`subpane-${p}`);
    if (pane) pane.hidden = p !== targetSubtab;
  }
  if (targetSubtab === 'active-queue' || targetSubtab === 'unparsable') {
    refreshImportQueue().catch(console.warn);
  } else if (targetSubtab === 'past-logs') {
    refreshImportLogs().catch(console.warn);
  }
}

function renderQueueCountdownTimers() {
  const now = Date.now();
  document.querySelectorAll('[data-next-retry]').forEach((el) => {
    const nextMs = Number(el.dataset.nextRetry);
    if (nextMs) {
      const remaining = nextMs - now;
      if (remaining <= 0) {
        el.textContent = 'Ready to retry';
        el.className = 'chip chip-ready';
      } else {
        el.textContent = `⏳ Retry in ${formatCountdown(remaining)}`;
      }
    }
  });
}

function switchToSingleReelFallback(url) {
  document.querySelectorAll('[data-import-tab]').forEach((b) =>
    b.classList.toggle('active', b.dataset.importTab === 'single-reel')
  );
  for (const pane of ['single-reel', 'batch-whatsapp', 'onenote', 'zip', 'paste-text']) {
    $(`pane-${pane}`).hidden = pane !== 'single-reel';
  }
  const singleUrlInput = $('single-reel-url');
  if (singleUrlInput) singleUrlInput.value = url;
  const fallbackBox = $('reel-fallback-box');
  if (fallbackBox) fallbackBox.hidden = false;
  const captionText = $('fallback-caption-text');
  if (captionText) captionText.focus();
  showToast('Switched to Single Reel tab. Paste caption or recipe text to extract with Gemini!');
}

async function refreshImportQueue() {
  if (!state.user) return;
  try {
    state.importQueue = await loadUserImportQueue(state.user.uid);
  } catch (err) {
    console.warn('Failed loading import queue:', err);
    return;
  }

  const { ready, waiting, unparsable, processing } = classifyQueueItems(state.importQueue);
  const activeCount = ready.length + waiting.length + processing.length;

  // Badges
  const queueBadge = $('batch-queue-badge');
  if (queueBadge) {
    queueBadge.textContent = String(activeCount);
    queueBadge.hidden = activeCount === 0;
  }
  const unparsableBadge = $('batch-unparsable-badge');
  if (unparsableBadge) {
    unparsableBadge.textContent = String(unparsable.length);
    unparsableBadge.hidden = unparsable.length === 0;
  }

  // Alert Banner
  const banner = $('batch-alert-banner');
  if (banner) {
    if (unparsable.length > 0) {
      banner.innerHTML = `<span>⚠️ <strong>${unparsable.length} unparsable URL(s)</strong> reached 10 failed attempts.</span> <button type="button" class="btn-ghost btn-sm" id="banner-view-unparsable-btn">View Unparsable URLs</button>`;
      banner.hidden = false;
      $('banner-view-unparsable-btn')?.addEventListener('click', () => switchBatchSubtab('unparsable'));
    } else if (waiting.length > 0) {
      const nextTime = formatCountdown((Number(waiting[0].nextRetryAt) || 0) - Date.now());
      banner.innerHTML = `<span>⏳ <strong>${waiting.length} failed item(s)</strong> waiting on 10-minute retry cooldown (next in ${nextTime}). Auto-retrying while tab is open.</span> <button type="button" class="btn-ghost btn-sm" id="banner-view-queue-btn">View Queue</button>`;
      banner.hidden = false;
      $('banner-view-queue-btn')?.addEventListener('click', () => switchBatchSubtab('active-queue'));
    } else {
      banner.hidden = true;
    }
  }

  // Active Queue Card List
  const queueList = $('batch-queue-list');
  const queueStatusText = $('queue-status-text');
  if (queueStatusText) {
    queueStatusText.textContent = `${activeCount} item(s) active (${ready.length} ready, ${waiting.length} in 10-min cooldown, ${processing.length} processing).`;
  }

  if (queueList) {
    const activeItems = [...processing, ...ready, ...waiting];
    if (activeItems.length === 0) {
      queueList.innerHTML = '<div class="empty-state">No items waiting in active queue. Successful imports are automatically erased from table.</div>';
    } else {
      queueList.innerHTML = '';
      activeItems.forEach((item) => {
        const card = document.createElement('div');
        card.className = 'queue-item-card';

        const isProc = item.status === 'processing';
        const isFailed = item.status === 'failed';
        const isPending = item.status === 'pending';
        const now = Date.now();
        const msLeft = (Number(item.nextRetryAt) || 0) - now;
        const isReady = isPending || (isFailed && msLeft <= 0);

        let chipHtml = '';
        if (isProc) {
          chipHtml = '<span class="chip chip-processing">Processing...</span>';
        } else if (isReady) {
          chipHtml = `<span class="chip chip-ready">Ready to retry</span> <span class="muted small">(Attempt ${item.attempts || 0}/10)</span>`;
        } else {
          chipHtml = `<span class="chip chip-cooldown" data-next-retry="${item.nextRetryAt}">⏳ Retry in ${formatCountdown(msLeft)}</span> <span class="muted small">(Attempt ${item.attempts}/10)</span>`;
        }

        card.innerHTML = `
          <div class="queue-item-header">
            <a href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer" class="queue-url">${escapeHtml(item.url)}</a>
            <div class="queue-badges">${chipHtml}</div>
          </div>
          ${item.lastError ? `<div class="queue-error-preview">Last error: ${escapeHtml(item.lastError)}</div>` : ''}
          <div class="queue-actions">
            <button type="button" class="btn-secondary btn-sm" data-action="retry-single">Retry Now</button>
            <button type="button" class="btn-ghost btn-sm" data-action="paste-caption-single">Paste Caption</button>
            <button type="button" class="btn-ghost btn-sm" data-action="dismiss-single">Dismiss</button>
          </div>
        `;

        card.querySelector('[data-action="retry-single"]')?.addEventListener('click', () => {
          runBatchImport([item], true);
        });
        card.querySelector('[data-action="paste-caption-single"]')?.addEventListener('click', () => {
          switchToSingleReelFallback(item.url);
        });
        card.querySelector('[data-action="dismiss-single"]')?.addEventListener('click', async () => {
          await deleteQueueItem(item.id);
          await refreshImportQueue();
          showToast('Item dismissed from queue.');
        });

        queueList.appendChild(card);
      });
    }
  }

  // Unparsable List
  const unparsableList = $('batch-unparsable-list');
  if (unparsableList) {
    if (unparsable.length === 0) {
      unparsableList.innerHTML = '<div class="empty-state">No unparsable URLs. URLs that fail 10 retry attempts will be listed here.</div>';
    } else {
      unparsableList.innerHTML = '';
      unparsable.forEach((item) => {
        const card = document.createElement('div');
        card.className = 'queue-item-card unparsable';

        const history = item.history || [];
        const historyHtml = history
          .map(
            (h) => `
              <div class="history-item">
                <div class="history-meta">Attempt ${h.attempt} • ${new Date(h.timestamp).toLocaleTimeString()}</div>
                <div class="history-error">${escapeHtml(h.error)}</div>
              </div>
            `
          )
          .join('');

        card.innerHTML = `
          <div class="queue-item-header">
            <a href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer" class="queue-url">${escapeHtml(item.url)}</a>
            <div class="queue-badges">
              <span class="chip chip-unparsable">10/10 Attempts Failed (Unparsable)</span>
            </div>
          </div>
          <div class="queue-error-preview">Last error: ${escapeHtml(item.lastError || 'Persistent extraction failure')}</div>
          <div class="queue-actions">
            <button type="button" class="btn-primary btn-sm" data-action="paste-caption">Paste Caption</button>
            <button type="button" class="btn-secondary btn-sm" data-action="reset-retry">Reset &amp; Retry</button>
            <button type="button" class="btn-ghost btn-sm" data-action="toggle-history">Attempt History (${history.length})</button>
            <button type="button" class="btn-danger btn-sm" data-action="dismiss">Dismiss</button>
          </div>
          <div class="history-drawer stack" hidden>
            <strong>Attempt History Log:</strong>
            ${historyHtml || '<div class="muted small">No detailed history recorded.</div>'}
          </div>
        `;

        const drawer = card.querySelector('.history-drawer');
        card.querySelector('[data-action="toggle-history"]')?.addEventListener('click', (e) => {
          drawer.hidden = !drawer.hidden;
          e.currentTarget.textContent = drawer.hidden
            ? `Attempt History (${history.length})`
            : 'Hide History';
        });
        card.querySelector('[data-action="paste-caption"]')?.addEventListener('click', () => {
          switchToSingleReelFallback(item.url);
        });
        card.querySelector('[data-action="reset-retry"]')?.addEventListener('click', async () => {
          await resetQueueItemForRetry(item.id);
          await refreshImportQueue();
          showToast('Item reset to pending. Retrying now...');
          runBatchImport([{ ...item, attempts: 0, status: 'pending' }], true);
        });
        card.querySelector('[data-action="dismiss"]')?.addEventListener('click', async () => {
          await deleteQueueItem(item.id);
          await refreshImportQueue();
          showToast('Unparsable URL dismissed.');
        });

        unparsableList.appendChild(card);
      });
    }
  }
}

async function refreshImportLogs() {
  if (!state.user) return;
  try {
    state.importLogs = await loadUserImportLogs(state.user.uid, 25);
  } catch (err) {
    console.warn('Failed loading import logs:', err);
    return;
  }

  const logsList = $('batch-past-logs-list');
  if (!logsList) return;

  if (state.importLogs.length === 0) {
    logsList.innerHTML = '<div class="empty-state">No past import logs recorded yet. Logs will appear here after running batch imports.</div>';
    return;
  }

  logsList.innerHTML = '';
  state.importLogs.forEach((log) => {
    const card = document.createElement('div');
    card.className = 'log-session-card';

    const dateStr = log.createdAtMs
      ? new Date(log.createdAtMs).toLocaleString()
      : 'Recent session';

    const details = log.details || [];
    const detailsLines = details
      .map((d) => {
        let icon = '⚪';
        if (d.status === 'saved') icon = '✅';
        else if (d.status === 'skipped') icon = '⏩';
        else if (d.status === 'blocked') icon = '⚠️';
        else if (d.status === 'failed') icon = '❌';
        else if (d.status === 'unparsable') icon = '🔴';
        return `<div>${icon} [${d.status.toUpperCase()}] ${escapeHtml(d.url)}: ${escapeHtml(d.title || d.message || '')}</div>`;
      })
      .join('');

    card.innerHTML = `
      <div class="card-header-row">
        <div>
          <strong>${escapeHtml(dateStr)}</strong>
          <div class="muted small">${log.totalUrls || details.length} total URL(s) processed</div>
        </div>
        <div class="log-metrics">
          <span class="chip chip-ready">✅ ${log.savedCount || 0} saved</span>
          <span class="chip chip-pending">⏩ ${log.skippedCount || 0} skipped</span>
          ${log.failedCount ? `<span class="chip chip-cooldown">❌ ${log.failedCount} failed</span>` : ''}
          ${log.blockedCount ? `<span class="chip chip-cooldown">⚠️ ${log.blockedCount} blocked</span>` : ''}
          ${log.unparsableCount ? `<span class="chip chip-unparsable">🔴 ${log.unparsableCount} unparsable</span>` : ''}
        </div>
      </div>
      <div class="row">
        <button type="button" class="btn-ghost btn-sm" data-action="toggle-details">Show Details (${details.length})</button>
        <button type="button" class="btn-ghost btn-sm" data-action="delete-log" data-id="${log.id}">Delete Log</button>
      </div>
      <div class="log-details-box stack" hidden>
        ${detailsLines || '<div class="muted">No event details recorded.</div>'}
      </div>
    `;

    const detailsBox = card.querySelector('.log-details-box');
    card.querySelector('[data-action="toggle-details"]')?.addEventListener('click', (e) => {
      detailsBox.hidden = !detailsBox.hidden;
      e.currentTarget.textContent = detailsBox.hidden
        ? `Show Details (${details.length})`
        : 'Hide Details';
    });
    card.querySelector('[data-action="delete-log"]')?.addEventListener('click', async () => {
      await deleteImportLog(log.id);
      await refreshImportLogs();
      showToast('Log entry removed.');
    });

    logsList.appendChild(card);
  });
}

async function runBatchImport(targetItems = null, alreadyEnqueued = false) {
  if (state.isBatchRunning) {
    return showToast('A batch import is already in progress. Please wait for it to complete.', true);
  }

  const whatsappText = $('batch-urls-input').dataset.whatsappText || '';
  const queue = targetItems || buildBatchQueue({
    urlsText: $('batch-urls-input').value,
    whatsappText,
    existingRecipes: state.recipes,
    includeAlreadySaved: true,
  }).items;

  if (!queue.length) {
    return showToast('No Reel URLs to process in queue.', true);
  }

  // Switch to new-batch subpane if starting fresh
  if (!targetItems) {
    switchBatchSubtab('new-batch');
  }

  const log = $('batch-log');
  log.hidden = false;
  log.innerHTML = '';
  $('batch-run-btn').disabled = true;
  $('batch-retry-failed-btn').hidden = true;
  state.isBatchRunning = true;

  try {
    const summary = await processBatchQueue(
      state.user.uid,
      queue,
      (evt) => {
        const line = document.createElement('div');
        line.className = 'batch-log-item';
        if (evt.type === 'wake') {
          line.textContent = `[Server] ${evt.message}`;
          line.classList.add('muted');
        } else if (evt.type === 'item_start') {
          line.textContent = `[${evt.index + 1}/${evt.total}] Processing ${evt.url} (Attempt ${(evt.attempts || 0) + 1})...`;
        } else if (evt.type === 'item_done') {
          if (evt.status === 'saved') {
            line.innerHTML = `✅ [${evt.index + 1}/${evt.total}] <strong>SAVED &amp; ERASED FROM QUEUE:</strong> "${escapeHtml(evt.title)}" <span class="muted">(${escapeHtml(evt.url)})</span>`;
            line.classList.add('log-success');
          } else if (evt.status === 'skipped') {
            line.innerHTML = `⏩ [${evt.index + 1}/${evt.total}] <strong>SKIPPED:</strong> Recipe already exists ("${escapeHtml(evt.title)}") <span class="muted">(${escapeHtml(evt.url)})</span>`;
            line.classList.add('log-skipped');
          } else if (evt.status === 'unparsable') {
            line.innerHTML = `🔴 [${evt.index + 1}/${evt.total}] <strong>UNPARSABLE (10 Attempts Reached):</strong> ${escapeHtml(evt.message)} <span class="muted">(${escapeHtml(evt.url)})</span>`;
            line.classList.add('log-error');
          } else if (evt.status === 'blocked') {
            line.innerHTML = `⚠️ [${evt.index + 1}/${evt.total}] <strong>BLOCKED:</strong> Scheduled retry in 10 minutes (${evt.attempts}/10): ${escapeHtml(evt.message)} <span class="muted">(${escapeHtml(evt.url)})</span>`;
            line.classList.add('log-warning');
          } else if (evt.status === 'failed') {
            line.innerHTML = `❌ [${evt.index + 1}/${evt.total}] <strong>FAILED:</strong> Scheduled retry in 10 minutes (${evt.attempts}/10): ${escapeHtml(evt.message)} <span class="muted">(${escapeHtml(evt.url)})</span>`;
            line.classList.add('log-error');
          }
        }
        log.appendChild(line);
        log.scrollTop = log.scrollHeight;
      },
      state.recipes,
      alreadyEnqueued
    );

    await refreshLibrary();
    await refreshImportQueue();
    await refreshImportLogs();

    const summaryMsg = `Batch complete: ${summary.saved} saved, ${summary.skipped} skipped, ${summary.failed.length + summary.blocked.length} scheduled for 10-min retry, ${summary.unparsable.length} unparsable.`;
    showToast(summaryMsg);

    const summaryLine = document.createElement('div');
    summaryLine.className = 'batch-log-item';
    summaryLine.style.marginTop = '0.5rem';
    summaryLine.style.fontWeight = '600';
    summaryLine.textContent = `--- Finished: ${summary.saved} saved & erased from queue, ${summary.skipped} already existed, ${summary.failed.length + summary.blocked.length} scheduled for 10-min retry, ${summary.unparsable.length} unparsable ---`;
    log.appendChild(summaryLine);

    const retryableItems = [...summary.blocked, ...summary.failed];
    if (retryableItems.length > 0) {
      state.lastBatchRetryableItems = retryableItems;
      const retryBtn = $('batch-retry-failed-btn');
      retryBtn.textContent = `Retry Failed / Blocked Now (${retryableItems.length})`;
      retryBtn.hidden = false;
    }
  } finally {
    state.isBatchRunning = false;
    $('batch-run-btn').disabled = false;
  }
}

function bindEvents() {
  // Auth handlers
  $('google-login-btn').addEventListener('click', async () => {
    try {
      await signInWithGoogle();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('email-auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = $('auth-email').value.trim();
    const password = $('auth-password').value;
    try {
      await signInWithEmail(email, password);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('register-btn').addEventListener('click', async () => {
    const email = $('auth-email').value.trim();
    const password = $('auth-password').value;
    try {
      await registerWithEmail(email, password);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('logout-btn').addEventListener('click', () => logoutUser());

  // Navigation buttons
  document.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const target = btn.dataset.nav;
      if (target === 'editor') {
        openRecipeEditor(null);
      } else if (target === 'shopping') {
        switchView('shopping');
        await refreshShoppingList();
      } else {
        // "Recipes" returns to an open list, and from the list to the home
        if (target === 'library' && state.activeView === 'library') openLibraryHome();
        switchView(target);
      }
    });
  });

  // Filters
  $('search-input').addEventListener('input', (e) => {
    state.filters.search = e.target.value;
    renderLibrary();
  });
  $('library-home-btn').addEventListener('click', openLibraryHome);

  for (const id of ['edit-category', 'bulk-category']) {
    $(id).addEventListener('change', () => {
      updateNewCategoryInput(id);
      if ($(id).value === NEW_CATEGORY) $(`${id}-new`).focus();
    });
  }

  // Categories the person adds
  $('category-edit-btn').addEventListener('click', () => openCategoryDialog(state.filters.category));
  $('category-close-btn').addEventListener('click', () => $('category-dialog').close());
  $('category-remove-btn').addEventListener('click', removeOwnCategory);
  $('category-form').addEventListener('submit', (e) => {
    e.preventDefault();
    submitCategoryDialog();
  });
  $('category-match-btn').addEventListener('click', pickCategoryMatches);
  $('category-name').addEventListener('input', () => {
    $('category-error').textContent = '';
    updateCategoryMatches();
  });
  $('category-recipe-search').addEventListener('input', (e) => {
    const wanted = e.target.value.trim().toLowerCase();
    for (const row of $('category-recipes').children) row.hidden = !row.dataset.search.includes(wanted);
  });
  // Enter in the recipe search would otherwise save the category
  $('category-recipe-search').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') e.preventDefault();
  });

  for (const mark of DIETARY_FILTERS) {
    const opt = document.createElement('option');
    opt.value = mark.id;
    opt.textContent = mark.label;
    $('filter-dietary').appendChild(opt);
  }
  $('filter-language').addEventListener('change', (e) => {
    state.filters.language = e.target.value;
    renderLibrary();
  });
  $('filter-dietary').addEventListener('change', (e) => {
    state.filters.dietary = e.target.value;
    renderLibrary();
  });
  $('filter-source')?.addEventListener('change', (e) => {
    state.filters.source = e.target.value;
    renderLibrary();
  });

  // Bulk selection and actions
  $('bulk-mode-toggle-btn')?.addEventListener('click', () => {
    state.isBulkMode = !state.isBulkMode;
    if (!state.isBulkMode) {
      state.selectedRecipeIds.clear();
    }
    renderLibrary();
  });

  $('bulk-select-all-btn')?.addEventListener('click', () => {
    const visible = filterRecipes(state.recipes, state.filters);
    visible.forEach((r) => state.selectedRecipeIds.add(r.id));
    state.isBulkMode = true;
    renderLibrary();
  });

  $('bulk-deselect-all-btn')?.addEventListener('click', () => {
    state.selectedRecipeIds.clear();
    renderLibrary();
  });

  $('bulk-exit-btn')?.addEventListener('click', () => {
    state.isBulkMode = false;
    state.selectedRecipeIds.clear();
    renderLibrary();
  });

  $('bulk-delete-btn')?.addEventListener('click', async () => {
    const count = state.selectedRecipeIds.size;
    if (count === 0) return showToast('No recipes selected to delete.', true);
    const confirmed = confirm(
      `Are you sure you want to delete ${count} selected recipe(s)? This cannot be undone.`
    );
    if (!confirmed) return;
    try {
      showToast(`Deleting ${count} recipe(s)...`);
      await bulkDeleteRecipes(state.user.uid, Array.from(state.selectedRecipeIds));
      state.selectedRecipeIds.clear();
      state.isBulkMode = false;
      await refreshLibrary();
      showToast(`Deleted ${count} recipe(s).`);
    } catch (err) {
      showToast(`Failed to delete recipes: ${err.message}`, true);
    }
  });

  $('bulk-edit-btn')?.addEventListener('click', () => {
    const count = state.selectedRecipeIds.size;
    if (count === 0) return showToast('Select at least one recipe to edit.', true);

    const dialog = $('bulk-edit-dialog');
    if (!dialog) return;

    $('bulk-edit-modal-title').textContent = `Bulk Edit Labels (${count} recipes)`;


    // Reset fields & enable/disable states
    const form = $('bulk-edit-form');
    if (form) form.reset();

    $('bulk-category').disabled = true;
    fillCategorySelect('bulk-category', 'mains');
    $('bulk-language-select').disabled = true;
    $('bulk-source-select').disabled = true;
    $('bulk-dietary-mode').disabled = true;
    document.querySelectorAll('input[name="bulk-dietary"]').forEach((cb) => (cb.disabled = true));
    $('bulk-tags-input').disabled = true;

    dialog.showModal();
  });

  // Bulk Edit Modal field toggle handlers
  $('bulk-apply-category')?.addEventListener('change', (e) => {
    $('bulk-category').disabled = !e.target.checked;
    updateNewCategoryInput('bulk-category');
    if (e.target.checked) $('bulk-category').focus();
  });
  $('bulk-apply-language')?.addEventListener('change', (e) => {
    $('bulk-language-select').disabled = !e.target.checked;
  });
  $('bulk-apply-source')?.addEventListener('change', (e) => {
    $('bulk-source-select').disabled = !e.target.checked;
  });
  $('bulk-apply-dietary')?.addEventListener('change', (e) => {
    const checked = e.target.checked;
    $('bulk-dietary-mode').disabled = !checked;
    document.querySelectorAll('input[name="bulk-dietary"]').forEach((cb) => (cb.disabled = !checked));
  });
  $('bulk-apply-tags')?.addEventListener('change', (e) => {
    $('bulk-tags-input').disabled = !e.target.checked;
    if (e.target.checked) $('bulk-tags-input').focus();
  });

  $('bulk-modal-close-btn')?.addEventListener('click', () => $('bulk-edit-dialog')?.close());
  $('bulk-modal-cancel-btn')?.addEventListener('click', () => $('bulk-edit-dialog')?.close());

  // Bulk Edit Form Submission
  $('bulk-edit-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const count = state.selectedRecipeIds.size;
    if (count === 0) {
      showToast('No recipes selected.', true);
      $('bulk-edit-dialog')?.close();
      return;
    }

    const applyCategory = $('bulk-apply-category')?.checked;
    const applyLanguage = $('bulk-apply-language')?.checked;
    const applySource = $('bulk-apply-source')?.checked;
    const applyDietary = $('bulk-apply-dietary')?.checked;
    const applyTags = $('bulk-apply-tags')?.checked;

    if (!applyCategory && !applyLanguage && !applySource && !applyDietary && !applyTags) {
      showToast('Please check at least one label to update.', true);
      return;
    }

    const submitBtn = $('bulk-apply-submit-btn');
    const categoryError = applyCategory ? getCategorySelectError('bulk-category') : '';
    if (categoryError) return showToast(categoryError, true);

    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = 'Updating...';
    }

    try {
      showToast(`Updating labels for ${count} recipes...`);
      const newLanguage = applyLanguage ? $('bulk-language-select')?.value : null;
      const newSource = applySource ? $('bulk-source-select')?.value : null;
      const dietaryMode = $('bulk-dietary-mode')?.value || 'replace';
      const chosenDietary = applyDietary
        ? Array.from(document.querySelectorAll('input[name="bulk-dietary"]:checked')).map((cb) => cb.value)
        : null;
      const tagsToAdd = applyTags
        ? $('bulk-tags-input')?.value.split(',').map((t) => t.trim()).filter(Boolean)
        : null;

      const selectedIds = Array.from(state.selectedRecipeIds);
      const categoriesBefore = state.recipes.map((r) => ({ ...r }));

      for (const id of selectedIds) {
        const recipe = state.recipes.find((r) => r.id === id);
        const updates = computeBulkRecipeUpdates(recipe, {
          applyLanguage,
          newLanguage,
          applySource,
          newSource,
          applyDietary,
          chosenDietary,
          dietaryMode,
          applyTags,
          tagsToAdd,
        });
        if (applyCategory) Object.assign(updates, getPickedCategoryFields('bulk-category', recipe, categoriesBefore));

        if (Object.keys(updates).length > 0) {
          await bulkUpdateRecipes(state.user.uid, [id], updates);
          if (recipe) {
            Object.assign(recipe, updates);
          }
        }
      }

      state.selectedRecipeIds.clear();
      state.isBulkMode = false;
      renderLibrary();
      $('bulk-edit-dialog')?.close();
      showToast(`Successfully updated labels on ${count} recipes!`);
    } catch (err) {
      console.error('Bulk edit error:', err);
      showToast(`Failed to update recipes: ${err.message}`, true);
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Apply Updates';
      }
    }
  });

  // Detail actions
  $('detail-back-btn').addEventListener('click', () => switchView('library'));
  $('wake-lock-btn').addEventListener('click', () => {
    setWakeLockEnabled(!isWakeLockActive(), updateWakeLockButton);
  });

  $('detail-edit-btn').addEventListener('click', () => {
    const recipe = state.recipes.find((r) => r.id === state.selectedRecipeId);
    if (recipe) openRecipeEditor(recipe);
  });

  $('detail-delete-btn').addEventListener('click', async () => {
    if (!state.selectedRecipeId || !confirm('Delete this recipe permanently?')) return;
    await deleteRecipeById(state.selectedRecipeId);
    showToast('Recipe deleted.');
    await refreshLibrary();
    switchView('library');
  });

  $('detail-shopping-btn').addEventListener('click', async () => {
    const recipe = state.recipes.find((r) => r.id === state.selectedRecipeId);
    if (!recipe) return;
    await addShoppingItems(state.user.uid, recipe.ingredients || [], recipe.title);
    showToast('Ingredients added to Supermarket Shopping List.');
  });

  $('detail-share-btn').addEventListener('click', async () => {
    const recipe = state.recipes.find((r) => r.id === state.selectedRecipeId);
    if (!recipe) return;
    await library.photosReady();
    const latest = state.recipes.find((r) => r.id === recipe.id) || recipe;
    const shareId = await createOrUpdateShareLink(state.user.uid, latest);
    const shareUrl = new URL(`share.html?id=${shareId}`, window.location.href).toString();
    await navigator.clipboard?.writeText(shareUrl).catch(() => {});
    $('share-url-output').hidden = false;
    $('share-url-input').value = shareUrl;
    showToast('Read-only share link created and copied!');
    await refreshLibrary();
  });

  $('detail-translate-btn').addEventListener('click', async () => {
    const recipe = state.recipes.find((r) => r.id === state.selectedRecipeId);
    if (!recipe) return;
    const targetLanguage = recipe.language === 'he' ? 'en' : 'he';
    const btn = $('detail-translate-btn');
    btn.disabled = true;
    btn.textContent = 'Translating...';
    try {
      const translated = await translateRecipe(recipe, targetLanguage);
      await saveRecipe(
        state.user.uid,
        {
          ...recipe,
          ...translated,
          notes: recipe.notes,
          rating: recipe.rating,
          // A category the person added keeps the name they gave it
          ...(recipe.ownCategory && { category: recipe.category }),
        },
        recipe.id,
        { keepPhoto: true }
      );
      await refreshLibrary();
      openRecipeDetail(recipe.id);
      showToast(`Translated to ${targetLanguage === 'he' ? 'Hebrew' : 'English'}.`);
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  });

  $('detail-pdf-btn')?.addEventListener('click', async () => {
    await library.photosReady();
    const recipe = state.recipes.find((r) => r.id === state.selectedRecipeId);
    if (!recipe) return showToast('Recipe not found', true);
    try {
      exportRecipesToPdf([recipe], { title: recipe.title });
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Editor form - Recipe Photo management (Upload, Paste from clipboard, Drag & Drop, Remove)
  const handleRecipePhotoFile = async (fileOrBlobOrUrl, successMsg = 'Photo attached!') => {
    if (!fileOrBlobOrUrl) return;
    try {
      showToast('Loading & processing photo...');
      const dataUri = await compressImageToDataUri(fileOrBlobOrUrl);
      state.pendingThumbnailDataUri = dataUri;
      updatePhotoPreviewUI(dataUri);
      showToast(successMsg);
      return dataUri;
    } catch (err) {
      console.error('Failed processing photo:', err);
      showToast(`Failed to process photo: ${err.message}`, true);
      throw err;
    }
  };

  const extractPhotoFromClipboardData = async (clipboardData) => {
    if (!clipboardData) return false;

    const tryProcess = async (candidate, msg) => {
      try {
        await handleRecipePhotoFile(candidate, msg);
        return true;
      } catch (err) {
        console.warn('Clipboard candidate processing failed:', err);
        return false;
      }
    };

    // 1. Check direct files (FileList)
    if (clipboardData.files && clipboardData.files.length > 0) {
      for (const file of clipboardData.files) {
        if (file && file.type && file.type.startsWith('image/')) {
          if (await tryProcess(file, 'Pasted picture from clipboard!')) return true;
        }
      }
    }

    // 2. Check DataTransfer items
    if (clipboardData.items && clipboardData.items.length > 0) {
      for (const item of clipboardData.items) {
        if (item && item.type && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) {
            if (await tryProcess(file, 'Pasted picture from clipboard!')) return true;
          }
        }
      }
    }

    // 3. Check HTML snippet for <img> tag (common when copying from web pages / documents)
    const html = clipboardData.getData ? clipboardData.getData('text/html') : '';
    if (html) {
      const match = /<img[^>]+src=["']([^"']+)["']/i.exec(html);
      if (match && match[1]) {
        if (await tryProcess(match[1], 'Pasted picture from webpage!')) return true;
      }
    }

    // 4. Check plain text for data URI or web image URL
    const text = clipboardData.getData ? clipboardData.getData('text/plain')?.trim() : '';
    if (text) {
      if (text.startsWith('data:image/')) {
        if (await tryProcess(text, 'Pasted image data attached!')) return true;
      }
      if (/^https?:\/\/.+/i.test(text)) {
        if (await tryProcess(text, 'Loaded picture from pasted link!')) return true;
      }
    }

    return false;
  };

  const removeRecipePhoto = () => {
    state.pendingThumbnailDataUri = '';
    updatePhotoPreviewUI('');
    showToast('Photo removed.');
  };

  $('edit-thumb-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (file) {
      await handleRecipePhotoFile(file, 'Uploaded photo attached!');
    }
  });

  $('edit-thumb-remove-btn')?.addEventListener('click', removeRecipePhoto);
  $('edit-thumb-overlay-remove-btn')?.addEventListener('click', removeRecipePhoto);

  // Explicit Paste from Clipboard button
  $('edit-thumb-paste-btn')?.addEventListener('click', async () => {
    let handled = false;

    // Attempt 1: navigator.clipboard.read() for images (PNG, JPEG blobs)
    if (navigator.clipboard && navigator.clipboard.read) {
      try {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const imageType = item.types.find((t) => t.startsWith('image/'));
          if (imageType) {
            const blob = await item.getType(imageType);
            await handleRecipePhotoFile(blob, 'Pasted picture from clipboard!');
            handled = true;
            break;
          }
        }
      } catch (err) {
        console.warn('navigator.clipboard.read() error:', err);
      }
    }

    // Attempt 2: navigator.clipboard.readText() for image URLs or HTML
    if (!handled && navigator.clipboard && navigator.clipboard.readText) {
      try {
        const text = (await navigator.clipboard.readText())?.trim();
        if (text) {
          if (text.startsWith('data:image/') || /^https?:\/\/.+/i.test(text)) {
            await handleRecipePhotoFile(text, 'Loaded picture from clipboard link/data!');
            handled = true;
          } else if (text.includes('<img')) {
            const match = /<img[^>]+src=["']([^"']+)["']/i.exec(text);
            if (match && match[1]) {
              await handleRecipePhotoFile(match[1], 'Loaded picture from clipboard HTML!');
              handled = true;
            }
          }
        }
      } catch (textErr) {
        console.warn('navigator.clipboard.readText() error:', textErr);
      }
    }

    if (!handled) {
      showToast(
        'Click inside the box below and press Ctrl+V (or Right-Click & select Paste).',
        true
      );
      const pasteBox = $('edit-photo-pastebox');
      if (pasteBox) {
        pasteBox.focus();
        pasteBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    }
  });

  // Dedicated Contenteditable Paste Box (enables native browser right-click "Paste" & Ctrl+V)
  const pasteBox = $('edit-photo-pastebox');
  if (pasteBox) {
    pasteBox.addEventListener('paste', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const processed = await extractPhotoFromClipboardData(e.clipboardData);
      if (processed) {
        pasteBox.innerHTML = '✅ <strong>Picture pasted successfully!</strong>';
        setTimeout(() => {
          if (pasteBox) {
            pasteBox.innerHTML =
              '<span class="pastebox-placeholder">📷 <strong>Picture attached.</strong> Right-click here &amp; Paste (or Ctrl+V) to replace</span>';
          }
        }, 3000);
      } else {
        showToast('No picture found on clipboard. Copy an image first, then paste here.', true);
      }
    });

    // Also support drag & drop directly on pastebox
    ['dragenter', 'dragover'].forEach((eventName) => {
      pasteBox.addEventListener(eventName, (e) => {
        e.preventDefault();
        e.stopPropagation();
        pasteBox.classList.add('drag-over');
      });
    });

    ['dragleave', 'drop'].forEach((eventName) => {
      pasteBox.addEventListener(eventName, (e) => {
        e.preventDefault();
        e.stopPropagation();
        pasteBox.classList.remove('drag-over');
      });
    });

    pasteBox.addEventListener('drop', async (e) => {
      const file = e.dataTransfer?.files?.[0];
      if (file && file.type.startsWith('image/')) {
        await handleRecipePhotoFile(file, 'Dropped picture attached!');
      } else {
        showToast('Please drop an image file (JPEG, PNG, WebP).', true);
      }
    });
  }

  // Load Image from Web Link
  const loadPhotoFromUrlInput = async () => {
    const url = $('edit-thumb-url-input')?.value.trim();
    if (!url) return showToast('Please enter an image link (URL).', true);
    await handleRecipePhotoFile(url, 'Picture loaded from link!');
  };

  $('edit-thumb-url-btn')?.addEventListener('click', loadPhotoFromUrlInput);
  $('edit-thumb-url-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      loadPhotoFromUrlInput();
    }
  });

  // Global paste handler while in editor view
  window.addEventListener('paste', async (e) => {
    if (state.activeView !== 'editor') return;

    const activeEl = document.activeElement;
    const isOtherInput =
      activeEl &&
      (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA') &&
      activeEl.id !== 'edit-photo-pastebox' &&
      activeEl.id !== 'edit-thumb-url-input';

    // If typing in another text field and clipboard contains plain text without an image file, let standard text paste happen
    const hasPlainText = Boolean(e.clipboardData?.getData ? e.clipboardData.getData('text/plain') : '');
    const hasImageFile = Array.from(e.clipboardData?.items || []).some((it) =>
      it.type.startsWith('image/')
    );

    if (isOtherInput && hasPlainText && !hasImageFile) {
      return;
    }

    const processed = await extractPhotoFromClipboardData(e.clipboardData);
    if (processed) {
      e.preventDefault();
    }
  });

  $('editor-cancel-btn').addEventListener('click', () => {
    switchView(state.editingRecipeId ? 'detail' : 'library');
  });

  $('editor-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = $('edit-title')?.value.trim();
    if (!title) {
      showToast('Please enter a recipe title.', true);
      $('edit-title')?.focus();
      return;
    }

    const dietary = Array.from(document.querySelectorAll('input[name="edit-dietary"]:checked')).map(
      (cb) => cb.value
    );
    const ingredients = $('edit-ingredients')
      .value.split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map(parseIngredientLine);
    const steps = $('edit-steps')
      .value.split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const tags = $('edit-tags')
      .value.split(',')
      .map((t) => t.trim())
      .filter(Boolean);

    const existing = state.editingRecipeId
      ? state.recipes.find((r) => r.id === state.editingRecipeId)
      : null;

    const categoryError = getCategorySelectError('edit-category');
    if (categoryError) {
      showToast(categoryError, true);
      $('edit-category-new').focus();
      return;
    }

    const sourceVal = $('edit-source')?.value || (existing?.source || 'Manual');

    const photo = state.pendingThumbnailDataUri;
    const keepPhoto = Boolean(existing) && photo === state.savedThumbnailDataUri;

    try {
      const id = await saveRecipe(
        state.user.uid,
        {
          title,
          source: sourceVal,
          language: $('edit-language').value,
          category: existing?.category || state.editorCategory?.category || 'Other',
          ...getPickedCategoryFields('edit-category', existing || state.editorCategory, state.recipes),
          servings: $('edit-servings').value ? Number($('edit-servings').value) : null,
          prepTimeMinutes: $('edit-prep').value ? Number($('edit-prep').value) : null,
          cookTimeMinutes: $('edit-cook').value ? Number($('edit-cook').value) : null,
          sourceUrl: $('edit-source-url').value.trim() || null,
          tags,
          dietary,
          ingredients,
          steps,
          notes: $('edit-notes').value.trim(),
          rating: existing?.rating || 0,
          thumbnailDataUri: photo,
        },
        state.editingRecipeId,
        { keepPhoto }
      );
      showToast('Recipe saved!');
      const isNewPhoto = !keepPhoto && photo.startsWith('data:image/');
      await refreshLibrary(isNewPhoto ? new Map([[id, photo]]) : undefined);
      openRecipeDetail(id);
    } catch (saveErr) {
      console.error('Failed to save recipe:', saveErr);
      showToast(`Failed to save recipe: ${saveErr.message}`, true);
    }
  });

  // Import tabs
  document.querySelectorAll('[data-import-tab]').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => {
      const target = tabBtn.dataset.importTab;
      document.querySelectorAll('[data-import-tab]').forEach((b) =>
        b.classList.toggle('active', b === tabBtn)
      );
      for (const pane of ['single-reel', 'batch-whatsapp', 'onenote', 'zip', 'paste-text']) {
        $(`pane-${pane}`).hidden = pane !== target;
      }
      if (target === 'batch-whatsapp') {
        refreshImportQueue().catch(console.warn);
        refreshImportLogs().catch(console.warn);
      }
    });
  });

  // Single Reel extraction + fallback + live diagnostics
  const debugBox = $('reel-debug-box');
  const debugOutput = $('reel-debug-output');
  const toggleDebugBtn = $('toggle-debug-btn');
  const copyDebugBtn = $('copy-debug-btn');

  if (toggleDebugBtn) {
    toggleDebugBtn.addEventListener('click', () => {
      if (debugBox) debugBox.hidden = !debugBox.hidden;
    });
  }

  if (copyDebugBtn) {
    copyDebugBtn.addEventListener('click', async () => {
      if (debugOutput) {
        await navigator.clipboard?.writeText(debugOutput.textContent).catch(() => {});
        showToast('Diagnostics log copied to clipboard!');
      }
    });
  }

  subscribeApiLogs((line, full) => {
    if (debugOutput) {
      debugOutput.textContent = full;
      debugOutput.scrollTop = debugOutput.scrollHeight;
    }
  });

  $('single-reel-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const url = $('single-reel-url').value.trim();
    const statusEl = $('single-reel-status');
    const extractBtn = $('extract-reel-btn');
    statusEl.innerHTML = '<span class="muted">Starting extraction...</span>';
    $('reel-fallback-box').hidden = true;
    if (extractBtn) {
      extractBtn.disabled = true;
      extractBtn.textContent = 'Extracting...';
    }

    logApi(`--- NEW REEL EXTRACTION ---`);
    logApi(`Target URL: ${url}`);

    try {
      const result = await runSingleReelExtraction(url, '', (msg) => {
        statusEl.textContent = msg;
        logApi(`[Progress] ${msg}`);
      });
      if (result.status === 'blocked') {
        logApi(`Extraction requires manual fallback: ${result.message}`);
        statusEl.innerHTML = `<span style="color: #b42318; font-weight: 600;">⚠ ${escapeHtml(result.message)}</span>`;
        $('reel-fallback-box').hidden = false;
        $('fallback-caption-text').value = result.rawCaption || '';
        $('fallback-caption-text').dataset.sourceUrl = url;
        if (debugBox) debugBox.hidden = false;
      } else {
        logApi(`Extraction successful. Saving recipe "${result.recipe.title}"...`);
        const id = await saveRecipe(state.user.uid, {
          ...result.recipe,
          source: 'Reel',
          sourceUrl: result.recipe.sourceUrl || url,
        });
        statusEl.textContent = `Saved "${result.recipe.title}"!`;
        $('single-reel-url').value = '';
        await refreshLibrary();
        openRecipeDetail(id);
      }
    } catch (err) {
      logApi(`ERROR: ${err.name} - ${err.message}`);
      console.error('[Reel Extraction Error]', err);
      statusEl.innerHTML = `<span style="color: #b42318; font-weight: 600;">Failed: ${escapeHtml(err.message)}</span>`;
      // Open debug box and fallback immediately so user can inspect and paste caption
      if (debugBox) debugBox.hidden = false;
      $('reel-fallback-box').hidden = false;
      $('fallback-caption-text').dataset.sourceUrl = url;
      showToast(err.message, true);
    } finally {
      if (extractBtn) {
        extractBtn.disabled = false;
        extractBtn.textContent = 'Extract Recipe from Reel';
      }
    }
  });

  $('fallback-extract-btn').addEventListener('click', async () => {
    const text = $('fallback-caption-text').value.trim();
    const sourceUrl = $('fallback-caption-text').dataset.sourceUrl || null;
    if (!text) return showToast('Paste the Reel caption or text first.', true);
    try {
      const recipe = await runCaptionFallbackExtraction(text, sourceUrl, (msg) => {
        $('single-reel-status').textContent = msg;
      });
      const id = await saveRecipe(state.user.uid, {
        ...recipe,
        source: 'Reel',
        sourceUrl: sourceUrl || recipe.sourceUrl,
      });
      $('reel-fallback-box').hidden = true;
      $('fallback-caption-text').value = '';
      await refreshLibrary();
      openRecipeDetail(id);
      showToast(`Saved "${recipe.title}"!`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Paste raw text tab
  $('paste-text-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = $('paste-raw-text').value.trim();
    const sourceUrl = $('paste-raw-url').value.trim() || null;
    if (!text) return;
    $('paste-text-status').textContent = 'Parsing recipe via Gemini...';
    try {
      const recipe = await runCaptionFallbackExtraction(text, sourceUrl, (msg) => {
        $('paste-text-status').textContent = msg;
      });
      const id = await saveRecipe(state.user.uid, {
        ...recipe,
        source: 'Manual',
        sourceUrl: sourceUrl || recipe.sourceUrl,
      });
      $('paste-raw-text').value = '';
      $('paste-raw-url').value = '';
      $('paste-text-status').textContent = '';
      await refreshLibrary();
      openRecipeDetail(id);
    } catch (err) {
      $('paste-text-status').textContent = err.message;
      showToast(err.message, true);
    }
  });

  // --- Persistent Batch Import Queue & Attempt Logs ---

  document.querySelectorAll('[data-batch-subtab]').forEach((btn) => {
    btn.addEventListener('click', () => switchBatchSubtab(btn.dataset.batchSubtab));
  });

  // WhatsApp file picker
  $('whatsapp-file-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    const { items, duplicateCount, alreadySavedCount } = buildBatchQueue({
      urlsText: $('batch-urls-input').value,
      whatsappText: text,
      existingRecipes: state.recipes,
      includeAlreadySaved: true,
    });
    $('batch-urls-input').value = items.map((i) => i.url).join('\n');
    $('batch-summary').textContent =
      `Found ${items.length} Reel link(s) (${alreadySavedCount} already saved in library, ${duplicateCount} duplicate links in file).`;
    $('batch-urls-input').dataset.whatsappText = text;
    $('batch-retry-failed-btn').hidden = true;
  });

  $('batch-run-btn').addEventListener('click', () => runBatchImport());

  $('batch-retry-failed-btn').addEventListener('click', () => {
    if (state.lastBatchRetryableItems?.length) {
      runBatchImport(state.lastBatchRetryableItems, true);
    }
  });

  $('batch-clear-btn').addEventListener('click', () => {
    $('batch-urls-input').value = '';
    $('batch-urls-input').dataset.whatsappText = '';
    $('batch-summary').textContent = '';
    $('batch-log').innerHTML = '';
    $('batch-log').hidden = true;
    $('batch-retry-failed-btn').hidden = true;
    $('whatsapp-file-input').value = '';
  });

  // Action buttons for queue subpane
  $('queue-retry-ready-btn')?.addEventListener('click', () => {
    const { ready } = classifyQueueItems(state.importQueue);
    if (!ready.length) return showToast('No items currently ready for retry.', true);
    runBatchImport(ready, true);
  });

  $('queue-retry-all-btn')?.addEventListener('click', () => {
    const { ready, waiting } = classifyQueueItems(state.importQueue);
    const all = [...ready, ...waiting];
    if (!all.length) return showToast('No pending or failed items in queue.', true);
    runBatchImport(all, true);
  });

  $('queue-refresh-btn')?.addEventListener('click', () => refreshImportQueue());

  // Action buttons for unparsable subpane
  $('unparsable-refresh-btn')?.addEventListener('click', () => refreshImportQueue());

  $('unparsable-clear-all-btn')?.addEventListener('click', async () => {
    if (!confirm('Are you sure you want to dismiss and clear all unparsable URLs?')) return;
    await clearAllUnparsableItems(state.user.uid);
    await refreshImportQueue();
    showToast('All unparsable URLs cleared.');
  });

  // Action buttons for past logs subpane
  $('logs-refresh-btn')?.addEventListener('click', () => refreshImportLogs());

  // Interval: live countdowns every 5s & auto-retry check when tab is open
  setInterval(async () => {
    renderQueueCountdownTimers();

    // Wait for the library, because retries use it to skip recipes that are already saved
    if (!state.user || !state.isStartupLoaded || state.isBatchRunning) return;

    // Check if any items in importQueue are failed and reached their 10-minute cooldown
    const now = Date.now();
    const readyToAutoRetry = (state.importQueue || []).filter(
      (item) => item.status === 'failed' && Number(item.nextRetryAt) <= now
    );

    if (readyToAutoRetry.length > 0) {
      console.log(`[Auto-Retry] Triggering batch for ${readyToAutoRetry.length} ready item(s)...`);
      showToast(`Auto-retrying ${readyToAutoRetry.length} failed item(s) whose 10-minute cooldown elapsed...`);
      await runBatchImport(readyToAutoRetry, true);
    }
  }, 10000);

  // OneNote importer
  $('onenote-parse-btn').addEventListener('click', async () => {
    const file = $('onenote-file-input').files?.[0];
    if (!file) return showToast('Select an exported OneNote .html, .docx, or .pdf file.', true);
    $('onenote-status').textContent = 'Uploading & parsing via Gemini...';
    try {
      const result = await extractRecipesFromOneNoteFile(file, (msg) => {
        $('onenote-status').textContent = msg;
      });
      state.pendingOneNoteRecipes = result.recipes || [];
      state.pendingOneNoteUnparsed = result.unparsed || [];
      state.pendingOneNoteFailed = [];
      const unparsedCount = state.pendingOneNoteUnparsed.length;
      $('onenote-status').textContent = `Parsed ${state.pendingOneNoteRecipes.length} recipe(s)${unparsedCount ? ` (${unparsedCount} incomplete/unparsed note(s) to review)` : ''}.`;
      renderOneNotePreview();
    } catch (err) {
      $('onenote-status').textContent = err.message;
      showToast(err.message, true);
    }
  });

  $('onenote-select-all-btn')?.addEventListener('click', () => {
    document.querySelectorAll('.onenote-pick').forEach((cb) => (cb.checked = true));
    updateOneNoteSaveBtnText();
  });

  $('onenote-deselect-all-btn')?.addEventListener('click', () => {
    document.querySelectorAll('.onenote-pick').forEach((cb) => (cb.checked = false));
    updateOneNoteSaveBtnText();
  });

  $('onenote-preview-list')?.addEventListener('change', (e) => {
    if (e.target.classList.contains('onenote-pick')) {
      updateOneNoteSaveBtnText();
    }
  });

  $('onenote-save-btn').addEventListener('click', async () => {
    const selectedIndices = Array.from(document.querySelectorAll('.onenote-pick:checked')).map((cb) =>
      Number(cb.dataset.idx)
    );
    if (!selectedIndices.length) {
      return showToast('No recipes selected to import.', true);
    }

    $('onenote-save-btn').disabled = true;
    $('onenote-status').textContent = `Importing ${selectedIndices.length} recipe(s)...`;

    let saved = 0;
    let skipped = 0;
    let failed = 0;
    const sessionLogDetails = [];
    const remainingRecipes = [];

    // Map existing recipe titles for deduplication (prevent overwrites)
    const existingTitles = new Set(
      state.recipes.map((r) => (r.title || '').trim().toLowerCase()).filter(Boolean)
    );

    for (let i = 0; i < state.pendingOneNoteRecipes.length; i += 1) {
      const recipe = state.pendingOneNoteRecipes[i];
      if (!selectedIndices.includes(i)) {
        remainingRecipes.push(recipe);
        continue;
      }

      const normTitle = (recipe.title || '').trim().toLowerCase();
      if (normTitle && existingTitles.has(normTitle)) {
        skipped += 1;
        sessionLogDetails.push({
          url: recipe.sourceUrl || `OneNote:${recipe.title}`,
          status: 'skipped',
          title: recipe.title,
          message: `Recipe already exists ("${recipe.title}") - skipped to prevent overwrite.`,
          timestamp: Date.now(),
        });
        continue;
      }

      try {
        await saveRecipe(state.user.uid, {
          ...recipe,
          source: 'OneNote',
          tags: recipe.tags?.includes('OneNote') ? recipe.tags : [...(recipe.tags || []), 'OneNote'],
        });
        saved += 1;
        if (normTitle) existingTitles.add(normTitle);
        sessionLogDetails.push({
          url: recipe.sourceUrl || `OneNote:${recipe.title}`,
          status: 'saved',
          title: recipe.title,
          timestamp: Date.now(),
        });
      } catch (err) {
        failed += 1;
        state.pendingOneNoteFailed.push({
          title: recipe.title,
          error: err.message,
          recipe,
        });
        sessionLogDetails.push({
          url: recipe.sourceUrl || `OneNote:${recipe.title}`,
          status: 'failed',
          title: recipe.title,
          message: err.message,
          timestamp: Date.now(),
        });
      }
    }

    // Record session execution log in Firestore importLogs
    try {
      await saveImportSessionLog(state.user.uid, {
        totalUrls: selectedIndices.length,
        savedCount: saved,
        skippedCount: skipped,
        failedCount: failed,
        unparsableCount: (state.pendingOneNoteUnparsed || []).length,
        summaryText: `OneNote import: ${saved} saved, ${skipped} skipped (already existed), ${failed} failed.`,
        details: sessionLogDetails,
      });
    } catch (logErr) {
      console.warn('Failed saving OneNote import log:', logErr);
    }

    state.pendingOneNoteRecipes = remainingRecipes;
    renderOneNotePreview();
    await refreshLibrary();
    await refreshImportLogs();

    $('onenote-save-btn').disabled = false;
    $('onenote-status').textContent = `Finished: ${saved} saved, ${skipped} skipped (already in library), ${failed} failed.`;
    showToast(`OneNote import: ${saved} saved, ${skipped} skipped, ${failed} failed.`);
  });

  // ==========================================
  // Zip Archive (.zip) Importer
  // ==========================================

  const loadZipSamplePackage = async (sampleName, displayName) => {
    const statusEl = $('zip-status');
    if (statusEl) {
      statusEl.className = 'status-box muted';
      statusEl.textContent = `Loading ${displayName}...`;
    }
    try {
      const res = await fetch(`assets/samples/${sampleName}.json`);
      if (!res.ok) throw new Error(`HTTP ${res.status}: Failed to load ${displayName}`);
      const recipes = await res.json();
      state.pendingZipRecipes = recipes;
      renderZipPreview();
      if (statusEl) {
        statusEl.className = 'status-box success';
        statusEl.textContent = `✅ Loaded ${recipes.length} recipes from "${displayName}". All recipes are pre-selected below. Click "Import Selected Recipes" to save them to your library.`;
      }
      $('zip-preview-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (err) {
      if (statusEl) {
        statusEl.className = 'status-box error';
        statusEl.textContent = `❌ Failed to load sample package: ${err.message}`;
      }
      showToast(err.message, true);
    }
  };

  $('zip-quick-all-btn')?.addEventListener('click', () => {
    loadZipSamplePackage('all_samples', 'All 3 Collections (54 Recipes)');
  });
  $('zip-quick-soups-btn')?.addEventListener('click', () => {
    loadZipSamplePackage('soups', 'Soups Collection (10 Recipes)');
  });
  $('zip-quick-salads-btn')?.addEventListener('click', () => {
    loadZipSamplePackage('salads', 'Salads Collection (21 Recipes)');
  });
  $('zip-quick-sides-btn')?.addEventListener('click', () => {
    loadZipSamplePackage('sides', 'Sides Collection (23 Recipes)');
  });

  $('zip-clear-file-btn')?.addEventListener('click', () => {
    const fileInput = $('zip-file-input');
    if (fileInput) fileInput.value = '';
    const statusEl = $('zip-status');
    if (statusEl) {
      statusEl.className = 'status-box muted';
      statusEl.textContent = '';
    }
    state.pendingZipRecipes = [];
    renderZipPreview();
  });

  const processUploadedZip = async () => {
    const file = $('zip-file-input')?.files?.[0];
    const statusEl = $('zip-status');
    if (!file) {
      if (statusEl) {
        statusEl.className = 'status-box error';
        statusEl.textContent = 'Please choose a .zip file to upload.';
      }
      return showToast('Please choose a .zip file to upload.', true);
    }

    if (statusEl) {
      statusEl.className = 'status-box muted';
      statusEl.textContent = 'Checking zip format (recipes.json + images/)...';
    }

    try {
      const validation = await validateZipArchive(file);
      if (!validation.valid) {
        if (statusEl) {
          statusEl.className = 'status-box error';
          statusEl.textContent = `❌ Format Error: ${validation.error}\n\nPlease verify that your .zip file contains a "recipes.json" file and an optional "images/" folder.`;
        }
        state.pendingZipRecipes = [];
        renderZipPreview();
        return showToast(validation.error, true);
      }

      if (statusEl) {
        statusEl.className = 'status-box muted';
        statusEl.textContent = `Format verified (${validation.recipesRaw.length} recipes, ${validation.imageCount} images). Extracting and structuring Hebrew recipe data...`;
      }

      const result = await extractRecipesFromZip(file, (p) => {
        if (statusEl) {
          statusEl.textContent = `Extracting recipe ${p.index} of ${p.total}: "${p.recipe.title}"...`;
        }
      });

      state.pendingZipRecipes = result.recipes || [];
      renderZipPreview();

      if (statusEl) {
        statusEl.className = 'status-box success';
        statusEl.textContent = `✅ Format verified! Successfully extracted ${result.recipes.length} recipes and ${result.imageCount} photos. Select the recipes you wish to import below.`;
      }
      $('zip-preview-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (err) {
      if (statusEl) {
        statusEl.className = 'status-box error';
        statusEl.textContent = `❌ Error reading zip: ${err.message}`;
      }
      state.pendingZipRecipes = [];
      renderZipPreview();
      showToast(err.message, true);
    }
  };

  $('zip-verify-btn')?.addEventListener('click', processUploadedZip);
  $('zip-file-input')?.addEventListener('change', () => {
    const file = $('zip-file-input')?.files?.[0];
    if (file) {
      processUploadedZip();
    }
  });

  $('zip-select-all-btn')?.addEventListener('click', () => {
    document.querySelectorAll('.zip-pick').forEach((cb) => (cb.checked = true));
    updateZipSaveBtnText();
  });

  $('zip-deselect-all-btn')?.addEventListener('click', () => {
    document.querySelectorAll('.zip-pick').forEach((cb) => (cb.checked = false));
    updateZipSaveBtnText();
  });

  $('zip-preview-list')?.addEventListener('change', (e) => {
    if (e.target.classList.contains('zip-pick')) {
      updateZipSaveBtnText();
    }
  });

  $('zip-save-btn')?.addEventListener('click', async () => {
    const selectedIndices = Array.from(document.querySelectorAll('.zip-pick:checked')).map((cb) =>
      Number(cb.dataset.idx)
    );
    if (!selectedIndices.length) {
      return showToast('Select at least one recipe to import.', true);
    }

    const saveBtn = $('zip-save-btn');
    const statusEl = $('zip-status');
    if (saveBtn) saveBtn.disabled = true;
    if (statusEl) {
      statusEl.className = 'status-box muted';
      statusEl.textContent = `Importing ${selectedIndices.length} recipe(s) to library...`;
    }

    let saved = 0;
    let skipped = 0;
    let failed = 0;
    const sessionLogDetails = [];
    const remainingRecipes = [];

    const existingTitles = new Set(
      state.recipes.map((r) => (r.title || '').trim().toLowerCase()).filter(Boolean)
    );

    for (let i = 0; i < state.pendingZipRecipes.length; i += 1) {
      const recipe = state.pendingZipRecipes[i];
      if (!selectedIndices.includes(i)) {
        remainingRecipes.push(recipe);
        continue;
      }

      const normTitle = (recipe.title || '').trim().toLowerCase();
      if (normTitle && existingTitles.has(normTitle)) {
        skipped += 1;
        sessionLogDetails.push({
          url: recipe.sourceUrl || `Zip:${recipe.title}`,
          status: 'skipped',
          title: recipe.title,
          message: `Recipe already exists ("${recipe.title}") - skipped to prevent overwrite.`,
          timestamp: Date.now(),
        });
        continue;
      }

      try {
        await saveRecipe(state.user.uid, {
          ...recipe,
          source: recipe.source || 'OneNote (PDF)',
          tags: Array.from(new Set(['OneNote', recipe.category, ...(recipe.tags || [])])).filter(Boolean),
        });
        saved += 1;
        if (normTitle) existingTitles.add(normTitle);
        sessionLogDetails.push({
          url: recipe.sourceUrl || `Zip:${recipe.title}`,
          status: 'saved',
          title: recipe.title,
          timestamp: Date.now(),
        });
      } catch (err) {
        failed += 1;
        remainingRecipes.push(recipe);
        sessionLogDetails.push({
          url: recipe.sourceUrl || `Zip:${recipe.title}`,
          status: 'failed',
          title: recipe.title,
          message: err.message,
          timestamp: Date.now(),
        });
      }
    }

    try {
      await saveImportSessionLog(state.user.uid, {
        totalUrls: selectedIndices.length,
        savedCount: saved,
        skippedCount: skipped,
        failedCount: failed,
        unparsableCount: 0,
        summaryText: `Zip archive import: ${saved} saved, ${skipped} skipped (already existed), ${failed} failed.`,
        details: sessionLogDetails,
      });
    } catch (logErr) {
      console.warn('Failed saving Zip import log:', logErr);
    }

    state.pendingZipRecipes = remainingRecipes;
    renderZipPreview();
    await refreshLibrary();
    await refreshImportLogs();

    if (saveBtn) saveBtn.disabled = false;
    const finalMsg = `Zip import finished: ${saved} saved, ${skipped} skipped (already existed), ${failed} failed.`;
    if (statusEl) {
      statusEl.className = failed ? 'status-box error' : 'status-box success';
      statusEl.textContent = `✅ ${finalMsg}`;
    }
    showToast(finalMsg);
  });

  // Shopping list actions
  $('shopping-add-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('shopping-new-item');
    if (!input.value.trim()) return;
    await addSingleShoppingItem(state.user.uid, input.value);
    input.value = '';
    await refreshShoppingList();
  });

  $('shopping-clear-btn').addEventListener('click', async () => {
    await clearCheckedShoppingItems(state.shoppingItems);
    await refreshShoppingList();
  });

  // Settings & Export
  $('settings-form').addEventListener('submit', (e) => {
    e.preventDefault();
    saveAppConfig({ apiUrl: $('settings-api-url').value.trim() });
    showToast('Settings saved on this device.');
  });

  // Export filters changes
  ['export-filter-category', 'export-filter-dietary', 'export-filter-tag', 'export-filter-language'].forEach((id) => {
    $(id)?.addEventListener('change', updateExportMatchCount);
  });

  // Export actions
  $('export-pdf-btn')?.addEventListener('click', async () => {
    await library.photosReady();
    const matches = filterRecipesForExport(state.recipes, getExportFilters());
    if (!matches.length) return showToast('No matching recipes to export.', true);
    try {
      exportRecipesToPdf(matches, { title: 'Recipe Manager Cookbook' });
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('export-md-btn')?.addEventListener('click', () => {
    const matches = filterRecipesForExport(state.recipes, getExportFilters());
    if (!matches.length) return showToast('No matching recipes to export.', true);
    downloadTextFile('recipes-export.md', recipesToMarkdown(matches), 'text/markdown');
    showToast(`Exported ${matches.length} recipe(s) to Markdown!`);
  });

  $('export-json-btn')?.addEventListener('click', async () => {
    await library.photosReady();
    const matches = filterRecipesForExport(state.recipes, getExportFilters());
    if (!matches.length) return showToast('No matching recipes to export.', true);
    downloadTextFile('recipes-export.json', recipesToJson(matches), 'application/json');
    showToast(`Exported ${matches.length} recipe(s) to JSON!`);
  });
}

function init() {
  bindEvents();
  // Keep the screen on in every view; the Cook Mode button turns it off.
  setWakeLockEnabled(true, updateWakeLockButton);
  const cfg = getAppConfig();
  if ($('settings-api-url')) {
    $('settings-api-url').value = cfg.apiUrl;
  }

  try {
    subscribeAuth(async (user) => {
      state.isStartupLoaded = false;
      state.user = user;
      if (!user) {
        state.recipes = [];
        openLibraryHome();
        library.close();
        switchTopLevelScreen('auth-screen');
        return;
      }
      $('user-label').textContent = user.email || user.displayName || 'Signed in';
      switchTopLevelScreen('app-shell');
      switchView('library');
      try {
        await Promise.all([
          openLibrary(),
          refreshShoppingList(),
          refreshImportQueue().catch(console.warn),
          refreshImportLogs().catch(console.warn),
        ]);
        state.isStartupLoaded = true;
      } catch (dbErr) {
        console.error('Failed loading library/shopping list/queue:', dbErr);
      }
    });
  } catch (err) {
    console.error('Failed to initialize Firebase Auth:', err);
    switchTopLevelScreen('auth-screen');
  }
}

init();
