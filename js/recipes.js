/**
 * Firestore recipe CRUD, thumbnail compression, search/filtering, and public read-only shares.
 */

import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocsFromServer,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'https://www.gstatic.com/firebasejs/11.1.0/firebase-firestore.js';
import { getFirebaseServices } from './firebase-client.js';
import { getRecipeGroup, matchesDietary } from './categories.js?v=2';

const RECIPES_COLLECTION = 'recipes';
const THUMBNAILS_COLLECTION = 'recipeThumbnails';
const SHARES_COLLECTION = 'sharedRecipes';

/**
 * Compress an uploaded image File/Blob, base64 data URI, or remote image URL into a compact JPEG data URI
 * suitable for Spark-tier Firestore storage without requiring Firebase Storage billing.
 *
 * @param {File | Blob | string} input
 * @param {number} [maxWidth]
 * @param {number} [quality]
 * @returns {Promise<string>}
 */
export function compressImageToDataUri(input, maxWidth = 600, quality = 0.78) {
  return new Promise((resolve, reject) => {
    if (!input) {
      return reject(new Error('No image provided.'));
    }

    const canvasFromImage = (img, fallbackSrc = '') => {
      try {
        const origWidth = img.naturalWidth || img.width || 0;
        const origHeight = img.naturalHeight || img.height || 0;
        if (!origWidth || !origHeight) {
          if (fallbackSrc) return fallbackSrc;
          throw new Error('Image dimensions are 0.');
        }
        const scale = origWidth > maxWidth ? maxWidth / origWidth : 1;
        const width = Math.max(1, Math.round(origWidth * scale));
        const height = Math.max(1, Math.round(origHeight * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        return canvas.toDataURL('image/jpeg', quality);
      } catch (canvasErr) {
        // If canvas is tainted by CORS (or canvas error), fallback to original source
        if (fallbackSrc) {
          return fallbackSrc;
        }
        throw canvasErr;
      }
    };

    // Case 1: File or Blob (from input[type=file], clipboard file, or drag-and-drop)
    if (input instanceof Blob || (input && typeof input.size === 'number')) {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Failed to read image file.'));
      reader.onload = () => {
        const dataUrl = String(reader.result);
        const img = new Image();
        // Do NOT set crossOrigin on local data URLs
        img.onerror = () => reject(new Error('Invalid image file format.'));
        img.onload = () => {
          try {
            resolve(canvasFromImage(img, dataUrl));
          } catch (_) {
            resolve(dataUrl);
          }
        };
        img.src = dataUrl;
      };
      reader.readAsDataURL(input);
      return;
    }

    // Case 2: String (data URI or web link)
    if (typeof input === 'string') {
      const trimmed = input.trim();
      if (!trimmed) {
        return reject(new Error('Image input was empty.'));
      }

      // If already a base64 data URI
      if (trimmed.startsWith('data:image/')) {
        const img = new Image();
        // Do NOT set crossOrigin on data URLs
        img.onerror = () => resolve(trimmed);
        img.onload = () => {
          try {
            resolve(canvasFromImage(img, trimmed));
          } catch (_) {
            resolve(trimmed);
          }
        };
        img.src = trimmed;
        return;
      }

      // If it is an HTTP or HTTPS web link
      if (/^https?:\/\//i.test(trimmed)) {
        // First try to fetch the image as a Blob to bypass canvas origin tainting when CORS is allowed
        if (typeof fetch === 'function') {
          fetch(trimmed, { mode: 'cors' })
            .then((res) => {
              if (res.ok) return res.blob();
              throw new Error(`HTTP ${res.status}`);
            })
            .then((blob) => {
              if (blob && blob.type.startsWith('image/')) {
                const reader = new FileReader();
                reader.onload = () => {
                  const dataUrl = String(reader.result);
                  const img = new Image();
                  img.onload = () => {
                    try {
                      resolve(canvasFromImage(img, dataUrl));
                    } catch (_) {
                      resolve(dataUrl);
                    }
                  };
                  img.onerror = () => resolve(trimmed);
                  img.src = dataUrl;
                };
                reader.readAsDataURL(blob);
                return;
              }
              throw new Error('Not an image blob');
            })
            .catch(() => {
              // If fetch fails (CORS restriction), load directly into an Image element without crossOrigin
              const img = new Image();
              img.onerror = () => {
                reject(
                  new Error('Image could not be loaded from this link. Please verify the URL.')
                );
              };
              img.onload = () => {
                try {
                  const dataUri = canvasFromImage(img, trimmed);
                  resolve(dataUri);
                } catch (_) {
                  // Fallback: URL itself will display in <img> preview and library cards
                  resolve(trimmed);
                }
              };
              img.src = trimmed;
            });
          return;
        }

        // Direct Image fallback
        const img = new Image();
        img.onerror = () => reject(new Error('Image could not be loaded from this link.'));
        img.onload = () => {
          try {
            resolve(canvasFromImage(img, trimmed));
          } catch (_) {
            resolve(trimmed);
          }
        };
        img.src = trimmed;
        return;
      }

      return reject(
        new Error('Invalid image format. Expected a file, data URI, or web link (https://...).')
      );
    }

    reject(new Error('Unsupported image input type.'));
  });
}

/** Firestore timestamps as plain objects, so recipes can be compared and stored on the device. */
function toPlainTimestamps(data) {
  return Object.fromEntries(
    Object.entries(data).map(([key, value]) => [
      key,
      typeof value?.toMillis === 'function'
        ? { seconds: value.seconds, nanoseconds: value.nanoseconds }
        : value,
    ])
  );
}

/**
 * Fetch all recipes owned by the signed-in user, newest first, without photos.
 * Reads from the server only: offline this rejects, rather than returning an empty library.
 * @param {string} ownerUid
 */
export async function fetchUserRecipes(ownerUid) {
  const { db } = getFirebaseServices();
  const snap = await getDocsFromServer(
    query(collection(db, RECIPES_COLLECTION), where('ownerUid', '==', ownerUid))
  );

  // Per user request: existing recipes that lack a source field are from Reel
  for (const d of snap.docs) {
    if (!d.data().source) {
      updateDoc(d.ref, { source: 'Reel' }).catch((err) => {
        console.warn(`Failed to migrate source for recipe ${d.id}:`, err);
      });
    }
  }

  return snap.docs
    .map((d) => ({ id: d.id, ...toPlainTimestamps(d.data()) }))
    .map((r) => ({ ...r, source: r.source || 'Reel' }))
    .sort((a, b) => (b.updatedAt?.seconds || 0) - (a.updatedAt?.seconds || 0));
}

const MAX_SINGLE_PHOTO_READS = 30;

/**
 * Download the photos of the given recipes. A recipe left out of the result has no stored photo.
 * @param {string} ownerUid
 * @param {string[]} recipeIds
 * @param {number} totalPhotos Number of photos in the whole library
 * @returns {Promise<Map<string, string>>} Data URI by recipe ID
 */
export async function fetchRecipePhotos(ownerUid, recipeIds, totalPhotos) {
  const { db } = getFirebaseServices();
  const found = new Map();

  // Most of the library is missing, such as on a new device: one query is quicker
  if (recipeIds.length > MAX_SINGLE_PHOTO_READS && recipeIds.length > totalPhotos / 2) {
    const snap = await getDocsFromServer(
      query(collection(db, THUMBNAILS_COLLECTION), where('ownerUid', '==', ownerUid))
    );
    snap.forEach((d) => found.set(d.id, d.data().dataUri || ''));
    return found;
  }

  for (let i = 0; i < recipeIds.length; i += MAX_SINGLE_PHOTO_READS) {
    await Promise.all(
      recipeIds.slice(i, i + MAX_SINGLE_PHOTO_READS).map(async (id) => {
        try {
          const snap = await getDocFromServer(doc(db, THUMBNAILS_COLLECTION, id));
          if (snap.exists()) found.set(id, snap.data().dataUri || '');
        } catch (err) {
          // The security rules answer "permission denied" for a photo that does not exist
          if (err.code !== 'permission-denied') throw err;
        }
      })
    );
  }
  return found;
}

/**
 * Create or update a recipe document and optional compressed thumbnail.
 * @param {string} ownerUid
 * @param {object} recipeData
 * @param {string | null} [existingId]
 * @param {{ keepPhoto?: boolean }} [options] keepPhoto leaves the stored photo of an existing recipe
 *   as it is. Use it when the photo was not edited, because this device may not have downloaded it yet.
 */
export async function saveRecipe(ownerUid, recipeData, existingId = null, { keepPhoto = false } = {}) {
  const { db } = getFirebaseServices();
  const recipeRef = existingId
    ? doc(db, RECIPES_COLLECTION, existingId)
    : doc(collection(db, RECIPES_COLLECTION));

  const thumbnailDataUri = recipeData.thumbnailDataUri || recipeData.thumbnailUrl || '';
  const source = recipeData.source || (recipeData.sourceUrl ? 'Reel' : (recipeData.tags?.includes('OneNote') ? 'OneNote' : 'Manual'));

  const cleanPayload = {
    ownerUid,
    title: (recipeData.title || 'Untitled Recipe').trim(),
    source,
    language: recipeData.language === 'he' ? 'he' : 'en',
    ingredients: Array.isArray(recipeData.ingredients) ? recipeData.ingredients : [],
    steps: Array.isArray(recipeData.steps) ? recipeData.steps : [],
    prepTimeMinutes: recipeData.prepTimeMinutes ?? null,
    cookTimeMinutes: recipeData.cookTimeMinutes ?? null,
    servings: recipeData.servings ?? null,
    category: recipeData.category || 'Other',
    dietary: Array.isArray(recipeData.dietary) ? recipeData.dietary : [],
    tags: Array.isArray(recipeData.tags) ? recipeData.tags : [],
    notes: recipeData.notes || '',
    rating: Number(recipeData.rating || 0),
    sourceUrl: recipeData.sourceUrl || null,
    updatedAt: serverTimestamp(),
  };
  // Left out when unknown, so that saving a recipe never takes it out of a category the person added
  if (recipeData.ownCategory !== undefined) {
    cleanPayload.ownCategory = Boolean(recipeData.ownCategory);
    cleanPayload.previousCategory = recipeData.previousCategory || null;
  }

  // The recipe and its photo are saved together, so no device sees a new version with an old photo
  const batch = writeBatch(db);
  if (!(existingId && keepPhoto)) {
    cleanPayload.hasThumbnail = Boolean(thumbnailDataUri);
    if (thumbnailDataUri.startsWith('data:image/')) {
      cleanPayload.thumbnailUpdatedAt = serverTimestamp();
      batch.set(doc(db, THUMBNAILS_COLLECTION, recipeRef.id), {
        ownerUid,
        dataUri: thumbnailDataUri,
        updatedAt: serverTimestamp(),
      });
    }
  }

  if (!existingId) {
    cleanPayload.createdAt = serverTimestamp();
    batch.set(recipeRef, cleanPayload);
  } else {
    batch.update(recipeRef, cleanPayload);
  }
  await batch.commit();

  if (existingId && !keepPhoto && !thumbnailDataUri) {
    // Not in the batch: the security rules refuse this when there is no stored photo
    await deleteDoc(doc(db, THUMBNAILS_COLLECTION, recipeRef.id)).catch(() => {});
  }

  return recipeRef.id;
}

export async function deleteRecipeById(recipeId) {
  const { db } = getFirebaseServices();
  await deleteDoc(doc(db, RECIPES_COLLECTION, recipeId));
  await deleteDoc(doc(db, THUMBNAILS_COLLECTION, recipeId)).catch(() => {});
}

/**
 * Publish a read-only snapshot in sharedRecipes/{shareId} so anyone with the link can view it.
 */
export async function createOrUpdateShareLink(ownerUid, recipe) {
  const { db } = getFirebaseServices();
  const shareId = recipe.shareId || crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  await setDoc(doc(db, SHARES_COLLECTION, shareId), {
    ownerUid,
    recipeId: recipe.id,
    title: recipe.title,
    language: recipe.language || 'en',
    ingredients: recipe.ingredients || [],
    steps: recipe.steps || [],
    prepTimeMinutes: recipe.prepTimeMinutes ?? null,
    cookTimeMinutes: recipe.cookTimeMinutes ?? null,
    servings: recipe.servings ?? null,
    category: recipe.category || 'Other',
    dietary: recipe.dietary || [],
    tags: recipe.tags || [],
    notes: recipe.notes || '',
    sourceUrl: recipe.sourceUrl || null,
    thumbnailDataUri: recipe.thumbnailDataUri || '',
    sharedAt: serverTimestamp(),
  });

  if (!recipe.shareId && recipe.id) {
    await updateDoc(doc(db, RECIPES_COLLECTION, recipe.id), { shareId });
  }
  return shareId;
}

export async function loadSharedRecipe(shareId) {
  const { db } = getFirebaseServices();
  const snap = await getDoc(doc(db, SHARES_COLLECTION, shareId));
  if (!snap.exists()) return null;
  return { id: snap.id, ...snap.data() };
}

/**
 * Bulk update specific fields across multiple recipe documents.
 * @param {string} ownerUid
 * @param {string[]} recipeIds
 * @param {Object} partialUpdates
 * @returns {Promise<number>}
 */
export async function bulkUpdateRecipes(ownerUid, recipeIds, partialUpdates) {
  if (!ownerUid || !Array.isArray(recipeIds) || recipeIds.length === 0) {
    return 0;
  }
  const { db } = getFirebaseServices();
  const updates = [];
  for (const id of recipeIds) {
    const recipeRef = doc(db, RECIPES_COLLECTION, id);
    const payload = {
      ...partialUpdates,
      updatedAt: serverTimestamp(),
    };
    updates.push(updateDoc(recipeRef, payload));
  }
  await Promise.all(updates);
  return recipeIds.length;
}

/**
 * Bulk delete multiple recipes by ID.
 * @param {string} ownerUid
 * @param {string[]} recipeIds
 * @returns {Promise<number>}
 */
export async function bulkDeleteRecipes(ownerUid, recipeIds) {
  if (!ownerUid || !Array.isArray(recipeIds) || recipeIds.length === 0) {
    return 0;
  }
  const { db } = getFirebaseServices();
  const deletes = [];
  for (const id of recipeIds) {
    deletes.push(deleteDoc(doc(db, RECIPES_COLLECTION, id)));
    deletes.push(deleteDoc(doc(db, THUMBNAILS_COLLECTION, id)).catch(() => {}));
  }
  await Promise.all(deletes);
  return recipeIds.length;
}

/**
 * Filter recipes client-side across title, ingredients, tags, dietary, and language.
 * `category` is the id of a category group, as getRecipeGroup in categories.js returns it.
 */
export function filterRecipes(recipes, { search = '', category = 'ALL', language = 'ALL', dietary = 'ALL', source = 'ALL' }) {
  const q = search.trim().toLowerCase();
  return recipes.filter((r) => {
    if (category !== 'ALL' && getRecipeGroup(r) !== category) return false;
    if (language !== 'ALL' && (r.language || 'en') !== language) return false;
    if (dietary !== 'ALL' && !matchesDietary(r, dietary)) return false;
    if (source !== 'ALL') {
      const rSource = r.source || (r.sourceUrl ? 'Reel' : (r.tags?.includes('OneNote') ? 'OneNote' : 'Manual'));
      if (rSource !== source) return false;
    }
    if (!q) return true;

    const haystack = [
      r.title,
      r.category,
      r.notes,
      ...(r.tags || []),
      ...(r.ingredients || []).map((i) => i.name),
      ...(r.steps || []),
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();

    return haystack.includes(q);
  });
}
