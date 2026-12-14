// IndexedDB storage. Every write that belongs together runs in one transaction.

const DB_NAME = 'element-notes';
const DB_VERSION = 1;
let dbPromise = null;

export function openDB() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('notebooks')) {
          db.createObjectStore('notebooks', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('photos')) {
          const store = db.createObjectStore('photos', { keyPath: 'id' });
          store.createIndex('byNotebook', 'notebookId');
          store.createIndex('byNotebookOrder', ['notebookId', 'order']);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  return dbPromise;
}

export function uid() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

function orderRange(notebookId) {
  return IDBKeyRange.bound([notebookId, -1], [notebookId, Number.MAX_SAFE_INTEGER]);
}

export async function listNotebooks() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('notebooks', 'readonly');
    const request = tx.objectStore('notebooks').getAll();
    request.onsuccess = () => {
      const list = request.result || [];
      list.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
      resolve(list);
    };
    request.onerror = () => reject(request.error);
  });
}

// True when another notebook already uses this name (case does not matter).
export async function nameTaken(name, exceptId) {
  const clean = String(name || '').trim().toLowerCase();
  if (!clean) return false;
  const list = await listNotebooks();
  return list.some((notebook) => notebook.id !== exceptId
    && notebook.name.trim().toLowerCase() === clean);
}

export async function getNotebook(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('notebooks', 'readonly');
    const request = tx.objectStore('notebooks').get(id);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error);
  });
}

export async function notebookInfo(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('photos', 'readonly');
    const store = tx.objectStore('photos');
    let count = 0;
    let cover = null;
    const countRequest = store.index('byNotebook').count(id);
    countRequest.onsuccess = () => {
      count = countRequest.result;
    };
    const coverRequest = store.index('byNotebookOrder').openCursor(orderRange(id));
    coverRequest.onsuccess = () => {
      const cursor = coverRequest.result;
      if (cursor && !cover) cover = cursor.value.thumb || cursor.value.blob;
    };
    tx.oncomplete = () => resolve({ count, cover });
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function getPhotos(notebookId) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('photos', 'readonly');
    const request = tx.objectStore('photos').index('byNotebook').getAll(notebookId);
    request.onsuccess = () => {
      const list = request.result || [];
      list.sort((a, b) => a.order - b.order);
      resolve(list);
    };
    request.onerror = () => reject(request.error);
  });
}

// Save a whole batch at once. If anything fails, nothing is written.
export async function saveBatch({ notebookId, newNotebookName, photos }) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['notebooks', 'photos'], 'readwrite');
    const notebookStore = tx.objectStore('notebooks');
    const photoStore = tx.objectStore('photos');
    const now = Date.now();
    let targetId = notebookId;
    let startOrder = 0;

    const writePhotos = () => {
      photos.forEach((photo, index) => {
        photoStore.add({
          id: uid(),
          notebookId: targetId,
          order: startOrder + index,
          blob: photo.blob,
          thumb: photo.thumb,
          type: photo.type || 'image/jpeg',
          width: photo.width || null,
          height: photo.height || null,
          name: photo.name || '',
          addedAt: now,
        });
      });
    };

    if (notebookId) {
      const request = notebookStore.get(notebookId);
      request.onsuccess = () => {
        const notebook = request.result;
        if (!notebook) {
          tx.abort();
          return;
        }
        startOrder = Number.isFinite(notebook.nextOrder) ? notebook.nextOrder : 0;
        notebook.nextOrder = startOrder + photos.length;
        notebook.updatedAt = now;
        notebookStore.put(notebook);
        writePhotos();
      };
    } else {
      targetId = uid();
      const name = (newNotebookName || '').trim().slice(0, 60) || 'Untitled';
      startOrder = 0;
      notebookStore.add({
        id: targetId,
        name,
        createdAt: now,
        updatedAt: now,
        nextOrder: photos.length,
      });
      writePhotos();
    }

    tx.oncomplete = () => resolve(targetId);
    tx.onerror = () => reject(tx.error || new Error('Save failed'));
    tx.onabort = () => reject(tx.error || new Error('Save failed'));
  });
}

export async function reorderPhotos(notebookId, orderedIds) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['photos', 'notebooks'], 'readwrite');
    const photoStore = tx.objectStore('photos');
    const notebookStore = tx.objectStore('notebooks');

    orderedIds.forEach((photoId, index) => {
      const request = photoStore.get(photoId);
      request.onsuccess = () => {
        const photo = request.result;
        if (!photo) return;
        photo.order = index;
        photoStore.put(photo);
      };
    });

    const notebookRequest = notebookStore.get(notebookId);
    notebookRequest.onsuccess = () => {
      const notebook = notebookRequest.result;
      if (!notebook) return;
      notebook.nextOrder = orderedIds.length;
      notebook.updatedAt = Date.now();
      notebookStore.put(notebook);
    };

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Reorder failed'));
    tx.onabort = () => reject(tx.error || new Error('Reorder failed'));
  });
}

export async function deletePhoto(photoId) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['photos', 'notebooks'], 'readwrite');
    const photoStore = tx.objectStore('photos');
    const notebookStore = tx.objectStore('notebooks');
    const getRequest = photoStore.get(photoId);
    getRequest.onsuccess = () => {
      const photo = getRequest.result;
      if (!photo) return;
      photoStore.delete(photoId);
      const nbRequest = notebookStore.get(photo.notebookId);
      nbRequest.onsuccess = () => {
        const notebook = nbRequest.result;
        if (!notebook) return;
        notebook.updatedAt = Date.now();
        notebookStore.put(notebook);
      };
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Delete failed'));
    tx.onabort = () => reject(tx.error || new Error('Delete failed'));
  });
}

export async function deleteNotebook(notebookId) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['photos', 'notebooks'], 'readwrite');
    const photoStore = tx.objectStore('photos');
    const notebookStore = tx.objectStore('notebooks');
    const cursorRequest = photoStore.index('byNotebook').openCursor(notebookId);
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (cursor) {
        cursor.delete();
        cursor.continue();
      }
    };
    notebookStore.delete(notebookId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Delete failed'));
    tx.onabort = () => reject(tx.error || new Error('Delete failed'));
  });
}

export async function renameNotebook(notebookId, name) {
  const db = await openDB();
  const clean = String(name || '').trim().slice(0, 60);
  if (!clean) throw new Error('A notebook needs a name');
  return new Promise((resolve, reject) => {
    const tx = db.transaction('notebooks', 'readwrite');
    const store = tx.objectStore('notebooks');
    const request = store.get(notebookId);
    request.onsuccess = () => {
      const notebook = request.result;
      if (!notebook) return;
      notebook.name = clean;
      notebook.updatedAt = Date.now();
      store.put(notebook);
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Rename failed'));
    tx.onabort = () => reject(tx.error || new Error('Rename failed'));
  });
}

// items: [{ name, photos:[{blob,thumb,type,width,height,name,addedAt}], mergeInto?: id }]
export async function importNotebooks(items) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['notebooks', 'photos'], 'readwrite');
    const notebookStore = tx.objectStore('notebooks');
    const photoStore = tx.objectStore('photos');
    const now = Date.now();
    // Next free page number per notebook. Two imports that merge into the
    // same notebook must never get the same start number.
    const alloc = new Map();

    const writePhotos = (notebookId, photos, startOrder) => {
      photos.forEach((photo, index) => {
        photoStore.add({
          id: uid(),
          notebookId,
          order: startOrder + index,
          blob: photo.blob,
          thumb: photo.thumb,
          type: photo.type || 'image/jpeg',
          width: photo.width || null,
          height: photo.height || null,
          name: photo.name || '',
          addedAt: photo.addedAt || now,
        });
      });
    };

    items.forEach((item) => {
      if (!item.mergeInto) {
        const id = uid();
        notebookStore.add({
          id,
          name: item.name,
          createdAt: now,
          updatedAt: now,
          nextOrder: item.photos.length,
        });
        writePhotos(id, item.photos, 0);
        return;
      }

      const countRequest = photoStore.index('byNotebook').count(item.mergeInto);
      countRequest.onsuccess = () => {
        const existingCount = countRequest.result || 0;
        const request = notebookStore.get(item.mergeInto);
        request.onsuccess = () => {
          const notebook = request.result;
          if (!notebook) return;
          const start = alloc.has(notebook.id)
            ? alloc.get(notebook.id)
            : Math.max(
              Number.isFinite(notebook.nextOrder) ? notebook.nextOrder : 0,
              existingCount
            );
          writePhotos(notebook.id, item.photos, start);
          alloc.set(notebook.id, start + item.photos.length);
          notebook.nextOrder = start + item.photos.length;
          notebook.updatedAt = now;
          notebookStore.put(notebook);
        };
      };
    });

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Import failed'));
    tx.onabort = () => reject(tx.error || new Error('Import failed'));
  });
}
