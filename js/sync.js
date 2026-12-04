import { mergeWatchlists, sameWatchlist } from "./watchlist-file.js";

export function fileKey(account, fileId) {
  return JSON.stringify([account, fileId]);
}

// Pair downloaded JSON with its version, even if another browser writes during the download.
export async function readSnapshot(drive, file, firstMeta) {
  let before = firstMeta || await drive.metadata(file);
  for (let attempt = 0; attempt < 3; attempt++) {
    const document = await drive.download(file);
    const after = await drive.metadata(file);
    if (after.version === before.version) return { meta: after, document };
    before = after;
  }
  throw new Error("This file is changing in Drive. Try syncing again.");
}

export function incorporate(record, snapshot) {
  const document = record ? mergeWatchlists(record.document, snapshot.document) : snapshot.document;
  return { ...record, name: snapshot.meta.name, version: snapshot.meta.version, document,
    dirty: !sameWatchlist(document, snapshot.document) };
}

export async function synchronize(key, drive, store) {
  for (let attempt = 0; attempt < 4; attempt++) {
    let local = await store.getFile(key);
    if (local.account !== drive.account) throw new Error("Reconnect with the Google account for this file.");
    let meta = await drive.metadata(local);
    if (local.version !== meta.version) {
      const snapshot = await readSnapshot(drive, local, meta);
      local = await store.changeFile(key, latest => incorporate(latest, snapshot));
      meta = snapshot.meta;
    }
    if (!local.dirty) return local;
    const before = await drive.metadata(local);
    if (meta.version !== before.version) continue;
    const uploaded = await drive.upload(local, local.document);
    const after = await drive.metadata(local);
    if (uploaded.version !== after.version) continue;
    // A ticker edit can commit locally while the upload is in flight.
    local = await store.changeFile(key, latest => ({ ...latest, version: after.version, name: after.name,
      dirty: !sameWatchlist(latest.document, local.document) }));
    if (!local.dirty) return local;
  }
  throw new Error("Changes are saved on this device. Another sync is needed.");
}
