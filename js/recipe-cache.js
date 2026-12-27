/**
 * On-device copy of the signed-in user's recipes and photos, kept in IndexedDB so the library
 * can be shown before the network answers. Firestore stays the source of truth.
 */

const DB_NAME = 'recipe-manager-cache';
const DB_VERSION = 1;
const RECIPES_STORE = 'recipes'; // key: uid -> array of recipes, without photos
const PHOTOS_STORE = 'photos'; // key: [uid, recipeId] -> { version, dataUri }

let dbPromise = null;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(RECIPES_STORE);
        request.result.createObjectStore(PHOTOS_STORE);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    dbPromise.catch(() => {
      dbPromise = null;
    });
  }
  return dbPromise;
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

const userPhotoRange = (uid) => IDBKeyRange.bound([uid], [uid, []]);

export const recipeCache = {
  /**
   * @param {string} uid
   * @returns {Promise<{ recipes: Array<object>, photos: Map<string, { version: string, dataUri: string }> } | null>}
   */
  async load(uid) {
    const db = await openDb();
    const tx = db.transaction([RECIPES_STORE, PHOTOS_STORE]);
    const photosStore = tx.objectStore(PHOTOS_STORE);
    const [recipes, keys, values] = await Promise.all([
      requestResult(tx.objectStore(RECIPES_STORE).get(uid)),
      requestResult(photosStore.getAllKeys(userPhotoRange(uid))),
      requestResult(photosStore.getAll(userPhotoRange(uid))),
    ]);
    if (!recipes) return null;
    return { recipes, photos: new Map(keys.map((key, i) => [key[1], values[i]])) };
  },

  async saveRecipes(uid, recipes) {
    const db = await openDb();
    const tx = db.transaction(RECIPES_STORE, 'readwrite');
    tx.objectStore(RECIPES_STORE).put(recipes, uid);
    await transactionDone(tx);
  },

  /**
   * @param {string} uid
   * @param {Map<string, { version: string, dataUri: string }>} changed
   * @param {string[]} removedIds
   */
  async savePhotos(uid, changed, removedIds = []) {
    const db = await openDb();
    const tx = db.transaction(PHOTOS_STORE, 'readwrite');
    const store = tx.objectStore(PHOTOS_STORE);
    for (const [id, photo] of changed) store.put(photo, [uid, id]);
    for (const id of removedIds) store.delete([uid, id]);
    await transactionDone(tx);
  },

  /** Remove everything, so nothing private stays on the device after sign-out. */
  async clear() {
    const db = await openDb();
    const tx = db.transaction([RECIPES_STORE, PHOTOS_STORE], 'readwrite');
    tx.objectStore(RECIPES_STORE).clear();
    tx.objectStore(PHOTOS_STORE).clear();
    await transactionDone(tx);
  },
};
