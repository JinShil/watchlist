import * as store from "./storage.js";
import { handledKey, importPrevious, previousLists } from "./legacy.js";
import { editTicker, updateHistory } from "./watchlist-file.js";
import { createDocument, incorporate, readDocument, synchronize } from "./sync.js";

const el = id => document.getElementById(id);
const writeAccess = { mode: "readwrite" };
const picker = { id: "watchlist", types: [{ description: "Watchlist JSON", accept: { "application/json": [".json"] } }] };
export const withLock = (key, action) => navigator.locks ? navigator.locks.request(key, action) : action();
const fileLock = action => withLock("jinshil.watchlist.local-files", action);

async function allowWrites(handle) {
  if (await handle.requestPermission(writeAccess) !== "granted") {
    throw new DOMException("File access was not granted. Select the file again to allow editing.", "NotAllowedError");
  }
}

function fileIssue(error) {
  if (error.name === "NotFoundError") return { kind: "missing", action: "Locate file",
    message: "The file could not be found. Locate it to reconnect, or save a copy of this watchlist." };
  if (error.name === "NotAllowedError" || error.name === "SecurityError") return { kind: "permission", action: "Reconnect to file",
    message: "File access is needed to save changes. Reconnect to grant permission." };
  return { kind: "error", action: "Retry", message: error.message || "The file could not be read or saved." };
}

export class Workspace extends EventTarget {
  file = null;
  choosing = true;
  busy = false;
  notice = "";
  timers = new Map();
  syncing = new Set();
  again = new Set();
  issues = new Map();

  async start() {
    if (!window.isSecureContext || typeof window.showOpenFilePicker !== "function" ||
        typeof window.showSaveFilePicker !== "function") {
      el("unsupported").hidden = false;
      return;
    }
    this.writer = crypto.randomUUID();
    this.channel = globalThis.BroadcastChannel && new BroadcastChannel("jinshil.watchlist.files");
    el("open-file").onclick = () => this.pick("open");
    el("create-file").onclick = () => this.pick("create");
    el("save-copy").onclick = () => this.pick("copy");
    el("file-action").onclick = () => this.actOnFile();
    el("change-file").onclick = () => { this.choosing = true; this.notice = ""; this.draw(); };
    el("cancel-choice").onclick = () => { this.choosing = false; this.notice = ""; this.draw(); };
    el("import-legacy").onclick = () => this.handleLegacy(true);
    el("skip-legacy").onclick = () => this.handleLegacy(false);

    const selected = await store.setting("selected");
    if (selected) {
      this.file = await store.getFile(selected);
      this.handle = await store.getHandle(selected);
      this.choosing = !this.file;
      // Read the current disk history before displaying the cache or queuing quotes.
      if (this.file) await this.sync(selected);
    }
    this.draw();
    this.dispatchEvent(new Event("change"));
    this.refreshLegacy().catch(error => this.message(error.message));
    if (this.channel) this.channel.onmessage = ({ data }) => {
      const work = data === "imports" ? this.refreshLegacy() : this.reloadLocal(data);
      work.catch(error => this.message(error.message));
    };
    const check = () => { if (!document.hidden && !this.busy) this.schedule(100); };
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    setInterval(check, 60_000);
  }

  message(text) { this.notice = text; this.draw(); }

  draw() {
    const key = this.file?.key;
    const issue = this.issues.get(key);
    el("file-chooser").hidden = !this.choosing;
    el("file-bar").hidden = !this.file;
    el("cancel-choice").hidden = !this.file;
    el("legacy-import").hidden = !this.file || this.choosing || !el("legacy-source").options.length;
    const message = this.notice || issue?.message || "";
    el("file-notice").textContent = message;
    el("file-notice").hidden = !message;
    for (const id of ["open-file", "create-file", "cancel-choice", "change-file", "save-copy", "import-legacy", "skip-legacy"]) {
      el(id).disabled = this.busy;
    }
    if (!this.file) return;
    el("file-name").textContent = this.file.name;
    el("file-status").textContent = this.syncing.has(key) ? "Checking file…" : this.file.dirty ?
      "Changes saved in this browser · Pending file save" : issue ? "Showing cached watchlist" : "Saved to file";
    el("file-action").textContent = issue?.action || (this.file.dirty ? "Save now" : "Check file");
    el("file-action").disabled = this.busy || this.syncing.has(key);
    el("save-copy").hidden = !issue;
  }

  async pick(mode) {
    if (this.busy) return;
    this.busy = true;
    this.message("");
    const source = this.file;
    let handle;
    try {
      // Open the native dialog in the click handler, before any asynchronous work.
      if (mode === "create" || mode === "copy") {
        const suggestedName = mode === "copy" ? source.name.replace(/\.json$/i, "") + " copy.json" : "watchlist.json";
        handle = await window.showSaveFilePicker({ ...picker, suggestedName });
      } else {
        [handle] = await window.showOpenFilePicker({ ...picker, multiple: false });
      }
      await allowWrites(handle);
      const saved = await fileLock(async () => {
        const known = await store.matchingKey(handle);
        if (mode === "locate" && known && known !== source.key) {
          throw new Error("That file belongs to a different watchlist in this browser. Use Change file to open it.");
        }
        const key = known || (mode === "locate" ? source.key : crypto.randomUUID());
        const creating = mode === "create" || mode === "copy";
        const initial = mode === "copy" ? (await store.getFile(source.key)).document : undefined;
        const disk = creating ? await createDocument(handle, initial) : await readDocument(handle);
        return store.changeFile(key, record => ({
          ...incorporate(creating ? null : record, disk), name: handle.name
        }), { handle, settings: { selected: key } });
      });
      this.file = saved;
      this.handle = handle;
      this.choosing = false;
      this.issues.delete(saved.key);
      this.notify(saved);
      if (saved.dirty) this.schedule(100);
    } catch (error) {
      if (handle || error.name !== "AbortError") this.notice = error.message;
    } finally { this.busy = false; this.draw(); }
  }

  async actOnFile() {
    if (this.busy || !this.file) return;
    const key = this.file.key;
    const issue = this.issues.get(key);
    if (issue?.kind === "missing") return this.pick("locate");
    this.busy = true;
    this.message("");
    try {
      if (issue?.kind === "permission") await allowWrites(this.handle);
      await this.sync(key);
    } catch (error) { this.issues.set(key, fileIssue(error)); }
    finally { this.busy = false; this.draw(); }
  }

  async refreshLegacy() {
    const lists = await previousLists();
    const select = el("legacy-source");
    const selected = select.value;
    select.replaceChildren(...lists.map(list => new Option(list.label, list.id)));
    if (lists.some(list => list.id === selected)) select.value = selected;
    this.draw();
  }

  async handleLegacy(importList) {
    if (this.busy || !this.file) return;
    const id = el("legacy-source").value;
    const key = this.file.key;
    this.busy = true;
    this.message("");
    try {
      await fileLock(async () => {
        if (await store.setting(handledKey(id))) return;
        if (importList) this.notify(await importPrevious(key, id, this.writer));
        else await store.setSetting(handledKey(id), true);
      });
      this.channel?.postMessage("imports");
      await this.refreshLegacy();
      if (importList) this.schedule(100, key);
    } catch (error) { this.notice = error.message; }
    finally { this.busy = false; this.draw(); }
  }

  notify(record, broadcast = true) {
    if (broadcast) this.channel?.postMessage(record.key);
    if (record.key !== this.file?.key || record.serial < this.file.serial) return;
    this.file = record;
    this.draw();
    this.dispatchEvent(new Event("change"));
  }

  async reloadLocal(key) {
    if (key !== this.file?.key) return;
    const [record, handle] = await Promise.all([store.getFile(key), store.getHandle(key)]);
    if (key !== this.file?.key || record.serial <= this.file.serial) return;
    this.handle = handle;
    this.notify(record, false);
  }

  async edit(key, symbol, present) {
    const saved = await store.changeFile(key, record => {
      const document = editTicker(record.document, symbol, present, this.writer);
      return document === record.document ? record : { ...record, document, dirty: true };
    });
    this.notify(saved);
    this.schedule(150, key);
  }

  async savePrice(key, history) {
    const saved = await store.changeFile(key, record => {
      const document = updateHistory(record.document, history);
      return document === record.document ? record : { ...record, document, dirty: true };
    });
    this.notify(saved);
    if (saved.dirty) this.schedule(750, key);
  }

  schedule(delay, key = this.file?.key) {
    if (!key || this.issues.has(key)) return;
    clearTimeout(this.timers.get(key));
    this.timers.set(key, setTimeout(() => this.sync(key), delay));
  }

  async sync(key) {
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    if (this.syncing.has(key)) { this.again.add(key); return; }
    this.syncing.add(key);
    this.draw();
    try {
      const saved = await fileLock(async () => {
        const handle = await store.getHandle(key);
        if (!handle) throw new DOMException("Choose the file again.", "NotFoundError");
        return synchronize(key, handle, store);
      });
      this.issues.delete(key);
      if (key !== this.file?.key || saved.serial > this.file.serial) this.notify(saved);
    } catch (error) {
      this.issues.set(key, fileIssue(error));
      await this.reloadLocal(key).catch(cacheError => this.message(cacheError.message));
    }
    finally {
      this.syncing.delete(key);
      this.draw();
      if (this.again.delete(key)) this.schedule(100, key);
    }
  }
}
