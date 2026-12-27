import assert from 'node:assert/strict';
import test from 'node:test';
import { createLibraryStore } from '../js/library-store.js';

const recipe = (id, extra = {}) => ({ id, title: id, hasThumbnail: true, ...extra });
const ts = (seconds) => ({ seconds, nanoseconds: 0 });

/** A store wired to an in-memory cache and server. `server` can be changed between syncs. */
function setup({ server, cached = null }) {
  const saved = { recipes: cached?.recipes ?? null, photos: new Map(cached?.photos ?? []) };
  const photoRequests = [];
  const shown = [];
  const store = createLibraryStore({
    cache: {
      load: async () => saved.recipes && { recipes: saved.recipes, photos: new Map(saved.photos) },
      saveRecipes: async (uid, recipes) => {
        saved.recipes = recipes;
      },
      savePhotos: async (uid, changed, removedIds = []) => {
        for (const [id, photo] of changed) saved.photos.set(id, photo);
        for (const id of removedIds) saved.photos.delete(id);
      },
      clear: async () => {
        saved.recipes = null;
        saved.photos.clear();
      },
    },
    fetchRecipes: async () => {
      if (server.offline) throw new Error('offline');
      return structuredClone(server.recipes);
    },
    fetchPhotos: async (uid, ids) => {
      photoRequests.push(ids);
      if (server.photosFail) throw new Error('network');
      return new Map(ids.filter((id) => server.photos[id]).map((id) => [id, server.photos[id]]));
    },
    onChange: (recipes) => shown.push(recipes),
  });
  return { store, saved, photoRequests, shown };
}

const original = (dataUri) => ({ version: 'original', dataUri });

test('first visit shows recipes before their photos, then stores both on the device', async () => {
  const server = { recipes: [recipe('a'), recipe('b', { hasThumbnail: false })], photos: { a: 'A1' } };
  const { store, saved, photoRequests, shown } = setup({ server });

  await store.open('u1');
  assert.deepEqual(shown[0].map((r) => r.thumbnailDataUri), ['', '']);
  await store.photosReady();
  assert.deepEqual(shown.at(-1).map((r) => r.thumbnailDataUri), ['A1', '']);
  assert.deepEqual(photoRequests, [['a']]);
  assert.equal(saved.recipes.length, 2);
  assert.deepEqual(saved.photos.get('a'), original('A1'));
});

test('a later visit with no changes shows the device copy once and downloads no photos', async () => {
  const recipes = [recipe('a')];
  const { store, photoRequests, shown } = setup({
    server: { recipes, photos: { a: 'A1' } },
    cached: { recipes, photos: [['a', original('A1')]] },
  });

  await store.open('u1');
  await store.photosReady();
  assert.equal(shown.length, 1);
  assert.equal(shown[0][0].thumbnailDataUri, 'A1');
  assert.deepEqual(photoRequests, []);
});

test('only new and replaced photos are downloaded, and deleted recipes disappear', async () => {
  const { store, saved, photoRequests, shown } = setup({
    server: {
      recipes: [recipe('a', { title: 'renamed' }), recipe('b', { thumbnailUpdatedAt: ts(9) }), recipe('new')],
      photos: { a: 'A1', b: 'B2', new: 'N1' },
    },
    cached: {
      recipes: [recipe('a'), recipe('b'), recipe('gone')],
      photos: [['a', original('A1')], ['b', original('B1')], ['gone', original('G1')]],
    },
  });

  await store.open('u1');
  await store.photosReady();
  assert.deepEqual(photoRequests, [['b', 'new']]);
  assert.deepEqual(
    shown.at(-1).map((r) => [r.title, r.thumbnailDataUri]),
    [['renamed', 'A1'], ['b', 'B2'], ['new', 'N1']]
  );
  assert.deepEqual([...saved.photos.keys()].sort(), ['a', 'b', 'new']);
});

test('offline keeps showing the device copy and reports the failed sync', async () => {
  const recipes = [recipe('a')];
  const { store, saved, shown } = setup({
    server: { offline: true },
    cached: { recipes, photos: [['a', original('A1')]] },
  });

  await assert.rejects(store.open('u1'), /offline/);
  assert.equal(shown.at(-1)[0].thumbnailDataUri, 'A1');
  assert.deepEqual(saved.recipes, recipes);
});

test('a failed photo download is retried on the next sync, a missing photo is not', async () => {
  const server = { recipes: [recipe('a'), recipe('missing')], photos: { a: 'A1' }, photosFail: true };
  const { store, photoRequests, shown } = setup({ server });

  await store.open('u1');
  await store.photosReady();
  server.photosFail = false;
  await store.refresh();
  await store.photosReady();
  assert.equal(shown.at(-1)[0].thumbnailDataUri, 'A1');

  const requestsSoFar = photoRequests.length;
  await store.refresh();
  await store.photosReady();
  assert.equal(photoRequests.length, requestsSoFar);
});

test('a photo just saved on this device is shown without downloading it', async () => {
  const server = { recipes: [recipe('a')], photos: { a: 'A1' } };
  const { store, saved, photoRequests, shown } = setup({
    server,
    cached: { recipes: server.recipes, photos: [['a', original('A1')]] },
  });

  await store.open('u1');
  server.recipes = [recipe('a', { thumbnailUpdatedAt: ts(5) })];
  await store.refresh(new Map([['a', 'A2']]));
  await store.photosReady();
  assert.equal(shown.at(-1)[0].thumbnailDataUri, 'A2');
  assert.deepEqual(saved.photos.get('a'), { version: '5.0', dataUri: 'A2' });
  assert.deepEqual(photoRequests, []);
});

test('signing out erases the device copy', async () => {
  const { store, saved } = setup({ server: { recipes: [recipe('a')], photos: { a: 'A1' } } });
  await store.open('u1');
  await store.photosReady();
  await store.close();
  assert.equal(saved.recipes, null);
  assert.equal(saved.photos.size, 0);
});
