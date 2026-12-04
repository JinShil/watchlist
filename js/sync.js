import { emptyWatchlist, mergeWatchlists, parseWatchlist, sameWatchlist } from "./watchlist-file.js";

const readText = async handle => (await handle.getFile()).text();

export async function readDocument(handle) {
  return parseWatchlist(await readText(handle));
}

// The original file stays in place until close. Check its contents again while
// the replacement is staged, since a desktop sync client can edit it too.
async function replaceContents(handle, expectedText, document) {
  const stream = await handle.createWritable({ mode: "exclusive" });
  try {
    await stream.write(JSON.stringify(document));
    if (await readText(handle) !== expectedText) {
      await stream.abort();
      return false;
    }
    await stream.close();
    return true;
  } catch (error) {
    await stream.abort().catch(() => {});
    throw error;
  }
}

export async function createDocument(handle, document = emptyWatchlist()) {
  if (!await replaceContents(handle, "", document)) {
    throw new Error("The destination contains data. Open it as a watchlist or choose a new filename.");
  }
  return readDocument(handle);
}

export function incorporate(record, disk) {
  const document = record ? mergeWatchlists(record.document, disk) : disk;
  const dirty = !sameWatchlist(document, disk);
  if (record && record.dirty === dirty && sameWatchlist(record.document, document)) return record;
  return { ...record, document, dirty };
}

export async function synchronize(key, handle, store) {
  if (await handle.queryPermission({ mode: "readwrite" }) !== "granted") {
    throw new DOMException("Reconnect to allow this browser to read and save the file.", "NotAllowedError");
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    const text = await readText(handle);
    const disk = parseWatchlist(text);
    const local = await store.changeFile(key, latest => incorporate(latest, disk));
    if (!local.dirty) return local;
    if (!await replaceContents(handle, text, local.document)) continue;

    // A browser edit may have committed while the stream was writing, or an
    // external writer may have replaced the file immediately after close().
    const written = await readDocument(handle);
    const latest = await store.changeFile(key, record => incorporate(record, written));
    if (!latest.dirty) return latest;
  }
  throw new Error("The file is changing. Your edits are in this browser. Retry saving.");
}
