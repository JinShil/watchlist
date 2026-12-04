let database;

// With no upgrade callback this only opens an existing database for migration.
export function openDatabase(name, upgrade) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name);
    let missing = false;
    req.onupgradeneeded = () => {
      if (upgrade) upgrade(req.result);
      else { missing = true; req.transaction.abort(); }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => missing ? resolve(null) : reject(req.error);
    req.onblocked = () => reject(new Error("Close other Watchlist tabs and try again."));
  });
}

async function db() {
  if (!database) {
    database = openDatabase("jinshil.watchlist.files", d => {
      d.createObjectStore("files", { keyPath: "key" });
      d.createObjectStore("handles", { keyPath: "key" });
      d.createObjectStore("settings");
    }).then(d => {
      d.onversionchange = () => { d.close(); database = undefined; };
      return d;
    }).catch(error => { database = undefined; throw error; });
  }
  return database;
}

export function result(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function read(store, key) {
  return result((await db()).transaction(store).objectStore(store).get(key));
}

export const getFile = key => read("files", key);
export const setting = key => read("settings", key);
export const getHandle = async key => (await read("handles", key))?.handle;

// isSameEntry is asynchronous. The workspace serializes lookup and binding
// across tabs so two handles for the same file receive the same cache key.
export async function matchingKey(handle) {
  const entries = await result((await db()).transaction("handles").objectStore("handles").getAll());
  for (const entry of entries) {
    try { if (await handle.isSameEntry(entry.handle)) return entry.key; }
    catch (error) { if (error.name !== "NotFoundError") throw error; }
  }
  return null;
}

function finished(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error("The browser couldn’t save this change."));
  });
}

export async function setSetting(key, value) {
  const tx = (await db()).transaction("settings", "readwrite");
  tx.objectStore("settings").put(value, key);
  return finished(tx);
}

// Bind the handle, remember the active file and commit its latest document
// together. Edits from another tab are read inside the same write transaction.
export async function changeFile(key, change, { handle, settings = {} } = {}) {
  const tx = (await db()).transaction(["files", "settings", "handles"], "readwrite");
  const done = finished(tx);
  const files = tx.objectStore("files");
  const req = files.get(key);
  let saved, failure;
  req.onsuccess = () => {
    try {
      saved = change(req.result);
      if (saved !== req.result) {
        saved = { ...saved, key, serial: (req.result?.serial ?? 0) + 1 };
        files.put(saved);
      }
      if (handle) tx.objectStore("handles").put({ key, handle });
      for (const [name, value] of Object.entries(settings)) tx.objectStore("settings").put(value, name);
    } catch (error) { failure = error; tx.abort(); }
  };
  try { await done; } catch (error) { throw failure || error; }
  return saved;
}
