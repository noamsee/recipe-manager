/**
 * Recipe library state: shows the on-device copy first, then syncs with the server.
 *
 * Recipe text is small, so the full list is re-read on every sync (this also catches recipes
 * deleted on another device). Photos are nearly all of the data, so each one is downloaded only
 * when its version differs from the copy already on the device.
 *
 * The cache and server functions are passed in, so this module runs in tests without Firebase.
 */

/** Changes whenever the recipe's photo is replaced. Recipes saved before this field existed share one value. */
export function photoVersion(recipe) {
  const ts = recipe.thumbnailUpdatedAt;
  return ts ? `${ts.seconds}.${ts.nanoseconds}` : 'original';
}

function needsPhoto(recipe, photos) {
  return Boolean(recipe.hasThumbnail) && photos.get(recipe.id)?.version !== photoVersion(recipe);
}

/**
 * @param {object} deps
 * @param {object} deps.cache See recipe-cache.js.
 * @param {(uid: string) => Promise<Array<object>>} deps.fetchRecipes All recipes, without photos.
 * @param {(uid: string, ids: string[], total: number) => Promise<Map<string, string>>} deps.fetchPhotos
 *   Data URI by recipe ID. An ID left out of the result has no stored photo.
 * @param {(recipes: Array<object>) => void} deps.onChange Called with the recipes to display.
 */
export function createLibraryStore({ cache, fetchRecipes, fetchPhotos, onChange }) {
  let uid = null;
  let recipes = null; // null until the cache or the server has answered
  let photos = new Map();
  let refreshCount = 0;
  let photoSync = null;

  const warnCache = (err) => console.warn('Recipe cache unavailable:', err);

  function emit() {
    onChange(
      recipes.map((r) => ({
        ...r,
        thumbnailDataUri: (r.hasThumbnail && photos.get(r.id)?.dataUri) || r.thumbnailUrl || '',
      }))
    );
  }

  async function downloadPhotos(forUid) {
    for (;;) {
      const needed = recipes.filter((r) => needsPhoto(r, photos));
      if (!needed.length) return;
      const found = await fetchPhotos(
        forUid,
        needed.map((r) => r.id),
        recipes.filter((r) => r.hasThumbnail).length
      );
      if (uid !== forUid) return;
      const changed = new Map(
        needed.map((r) => [r.id, { version: photoVersion(r), dataUri: found.get(r.id) || '' }])
      );
      for (const [id, photo] of changed) photos.set(id, photo);
      cache.savePhotos(forUid, changed).catch(warnCache);
      emit();
    }
  }

  function syncPhotos() {
    if (!photoSync) {
      const run = downloadPhotos(uid)
        .catch((err) => console.warn('Could not download recipe photos:', err))
        .finally(() => {
          if (photoSync === run) photoSync = null;
        });
      photoSync = run;
    }
    return photoSync;
  }

  return {
    /** Start showing a user's library: the on-device copy right away, then the synced one. */
    async open(nextUid) {
      uid = nextUid;
      recipes = null;
      photos = new Map();
      photoSync = null;
      const cached = await cache.load(nextUid).catch(warnCache);
      if (uid !== nextUid) return;
      if (cached) {
        recipes = cached.recipes;
        photos = cached.photos;
        emit();
      }
      await this.refresh();
    },

    /**
     * Sync with the server. Resolves once recipe text is current; photos continue in the background.
     * @param {Map<string, string>} [knownPhotos] Photos just saved from this device, by recipe ID.
     */
    async refresh(knownPhotos = new Map()) {
      const forUid = uid;
      refreshCount += 1;
      const thisRefresh = refreshCount;
      const latest = await fetchRecipes(forUid);
      if (uid !== forUid) return;

      const known = new Map();
      for (const r of latest) {
        if (knownPhotos.has(r.id)) {
          known.set(r.id, { version: photoVersion(r), dataUri: knownPhotos.get(r.id) });
        }
      }
      for (const [id, photo] of known) photos.set(id, photo);

      // A newer refresh has started, and its answer replaces this one
      if (thisRefresh === refreshCount) {
        const changed = JSON.stringify(latest) !== JSON.stringify(recipes);
        recipes = latest;
        const withPhoto = new Set(latest.filter((r) => r.hasThumbnail).map((r) => r.id));
        const removedIds = [...photos.keys()].filter((id) => !withPhoto.has(id));
        for (const id of removedIds) photos.delete(id);
        if (changed) {
          emit();
          cache.saveRecipes(forUid, latest).catch(warnCache);
        }
        if (known.size || removedIds.length) {
          cache.savePhotos(forUid, known, removedIds).catch(warnCache);
        }
        syncPhotos();
      } else if (known.size) {
        cache.savePhotos(forUid, known).catch(warnCache);
      }
    },

    /** Resolves when no photo is left to download, or when downloading them failed. */
    async photosReady() {
      if (recipes?.some((r) => needsPhoto(r, photos))) await syncPhotos();
    },

    /** Forget the user and erase the on-device copy. */
    async close() {
      uid = null;
      recipes = null;
      photos = new Map();
      photoSync = null;
      await cache.clear().catch(warnCache);
    },
  };
}
