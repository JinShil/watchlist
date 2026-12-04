import * as store from "./storage.js";
import { authorize, chooseDriveItem, configFrom, loadGoogle } from "./google-drive.js";
import { editTicker, updateHistory } from "./watchlist-file.js";
import { fileKey, incorporate, readSnapshot, synchronize } from "./sync.js";

const el = id => document.getElementById(id);
export const withLock = (key, action) => navigator.locks ? navigator.locks.request(key, action) : action();

export class Workspace extends EventTarget {
  file = null;
  session = null;
  writer = crypto.randomUUID();
  choosing = true;
  working = false;
  syncing = false;
  ready = false;
  legacy = [];
  timer = 0;
  channel = globalThis.BroadcastChannel && new BroadcastChannel("jinshil.watchlist.drive.v1");

  async start() {
    el("open-drive").onclick = () => this.connect("open");
    el("new-drive").onclick = () => { el("create-options").hidden = false; el("drive-name").focus(); };
    el("create-options").onsubmit = event => { event.preventDefault(); this.connect("folder"); };
    el("create-root").onclick = () => this.connect("root");
    el("sync-file").onclick = () => this.connected ? this.sync() : this.connect("reconnect");
    el("change-file").onclick = () => { this.choosing = true; this.message(""); this.draw(); };
    el("cancel-choice").onclick = () => { this.choosing = false; this.message(""); this.draw(); };
    el("retry-google").onclick = () => this.prepare();
    el("config-form").onsubmit = event => {
      event.preventDefault();
      this.configure().catch(error => this.message(error.message));
    };
    el("import-legacy").onclick = () => this.migrate(this.file.key).catch(error => this.message(error.message));
    el("skip-legacy").onclick = async () => {
      try { await store.setSetting("legacyHandled", true); this.finishLegacy(); }
      catch (error) { this.message(error.message); }
    };
    if (this.channel) this.channel.onmessage = ({ data }) => {
      if (data === "legacyHandled") { this.legacy = []; this.draw(); return; }
      if (data === this.file?.key) this.reloadLocal().catch(error => this.message(error.message));
    };
    const key = await store.setting("selected");
    this.file = key ? await store.getFile(key) : null;
    this.choosing = !this.file;
    this.legacy = await store.setting("legacyHandled") ? [] : store.legacySymbols();
    this.draw();
    this.dispatchEvent(new Event("change"));
    this.loadConfig().catch(error => this.message(error.message));
    const check = () => {
      if (document.hidden) return;
      this.reloadLocal().catch(error => this.message(error.message));
      this.schedule(100);
      this.draw();
    };
    window.addEventListener("online", () => {
      if (this.config && !this.ready) this.prepare();
      check();
    });
    window.addEventListener("offline", () => this.draw());
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    setInterval(check, 60_000);
  }

  async loadConfig() {
    const local = configFrom(await store.setting("browserConfig"));
    let hosted;
    try {
      const response = await fetch(new URL("../google-config.json", import.meta.url), { signal: AbortSignal.timeout(5000) });
      if (response.ok) hosted = configFrom(await response.json());
    } catch { /* Offline clients can still use their cached workspace. */ }
    this.config = hosted || local;
    this.hostConfigured = Boolean(hosted);
    el("google-setup").hidden = this.hostConfigured;
    el("google-setup").open = !this.config && !this.file;
    if (local && !hosted) {
      el("client-id").value = local.clientId;
      el("picker-key").value = local.pickerApiKey;
    }
    if (this.config && navigator.onLine) await this.prepare();
  }

  async configure() {
    const next = configFrom({ clientId: el("client-id").value, pickerApiKey: el("picker-key").value });
    if (!next) { this.message("Enter a web OAuth client ID and the browser key from the same Google Cloud project."); return; }
    await store.setSetting("browserConfig", next);
    this.config = next;
    this.session = null;
    el("google-setup").open = false;
    await this.prepare();
  }

  async prepare() {
    if (this.loadingGoogle) return;
    this.loadingGoogle = true;
    this.draw();
    el("retry-google").hidden = true;
    try {
      await loadGoogle();
      this.ready = true;
      this.message("");
    } catch (error) {
      this.ready = false;
      if (!this.file || navigator.onLine) this.message(error.message);
      el("retry-google").hidden = false;
    }
    this.loadingGoogle = false;
    this.draw();
  }

  get connected() {
    return Boolean(this.file && this.session?.authorized && this.session.account === this.file.account);
  }

  message(text) {
    el("drive-notice").textContent = text;
    el("drive-notice").hidden = !text;
  }

  draw() {
    el("file-chooser").hidden = !this.choosing;
    el("chooser-offline").hidden = navigator.onLine;
    el("file-bar").hidden = !this.file;
    el("cancel-choice").hidden = !this.file;
    el("seed-label").hidden = !this.legacy.length;
    el("legacy-import").hidden = !this.file || this.choosing || !this.legacy.length;
    el("legacy-count").textContent = this.legacy.length + " tickers from this browser’s previous watchlist.";
    for (const id of ["new-drive", "change-file", "cancel-choice"]) {
      el(id).disabled = this.working;
    }
    for (const id of ["open-drive", "create-folder", "create-root"]) {
      el(id).disabled = this.working || this.loadingGoogle || !navigator.onLine;
    }
    if (!this.file) return;
    el("file-name").textContent = this.file.name;
    el("file-name").title = this.file.email;
    let status = this.file.dirty ? "Saved on this device" : "Synced to Drive";
    if (this.syncing) status = "Syncing…";
    else if (!navigator.onLine) status = "Saved on this device · Offline";
    else if (!this.connected) status = this.file.dirty ? "Saved on this device · Pending sync" : "Showing last synced copy";
    else if (this.failedKey === this.file.key) status = "Saved on this device · Sync interrupted";
    el("sync-status").textContent = status;
    el("sync-file").textContent = this.connected ? "Sync now" : "Reconnect to sync";
    el("sync-file").disabled = this.working || this.syncing || this.loadingGoogle || !navigator.onLine;
  }

  async connect(mode) {
    if (this.working) return;
    if (!this.config) {
      el("google-setup").hidden = false;
      el("google-setup").open = true;
      this.message("Complete Google Drive setup to connect this browser.");
      el("client-id").focus();
      return;
    }
    if (!this.ready) {
      await this.prepare();
      if (this.ready) this.message("Google Drive is ready. Select your file action again.");
      return;
    }
    const name = el("drive-name").value.trim();
    if ((mode === "root" || mode === "folder") && !name) { el("drive-name").focus(); return; }
    this.working = true;
    this.draw();
    this.message("");
    try {
      const session = await authorize(this.config, mode === "reconnect" ? this.file.email : "");
      await session.identify();
      if (mode === "reconnect") {
        if (session.account !== this.file.account) throw new Error("This is a different Google account. Reconnect with the original account or choose Change file.");
        this.session = session;
        this.choosing = false;
        await this.sync();
        return;
      }
      const selected = mode === "root" ? { fileId: "root" } : await chooseDriveItem(this.config, session, mode === "folder");
      if (!selected) return;
      let item = selected;
      let creation;
      if (mode !== "open") {
        const filename = /\.json$/i.test(name) ? name : name + ".json";
        creation = JSON.stringify(["creating", session.account, selected.fileId, filename]);
        let id = await store.setting(creation);
        if (!id) { id = await session.newId(); await store.setSetting(creation, id); }
        item = await session.create(id, filename, selected);
      }
      const key = fileKey(session.account, item.fileId);
      const snapshot = await readSnapshot(session, item);
      this.file = await store.changeFile(key, existing => ({
        ...incorporate(existing, snapshot), ...item, account: session.account, email: session.email
      }), { selected: key });
      this.session = session;
      this.choosing = false;
      el("create-options").hidden = true;
      this.failedKey = null;
      try {
        if (creation) await store.setSetting(creation, null);
        if (creation && el("seed-legacy").checked && this.legacy.length) await this.migrate(key);
      } finally { this.notify(this.file); }
      if (this.file.dirty) this.schedule(150);
    } catch (error) { this.message(error.message); }
    finally { this.working = false; this.draw(); }
  }

  async migrate(key) {
    await withLock("watchlist.legacyImport", async () => {
      if (!await store.setting("legacyHandled")) this.notify(await store.importLegacy(key, this.legacy, this.writer));
      this.finishLegacy();
    });
    this.schedule(200);
  }

  finishLegacy() {
    this.legacy = [];
    this.channel?.postMessage("legacyHandled");
    this.draw();
  }

  notify(record, broadcast = true) {
    if (broadcast) this.channel?.postMessage(record.key);
    if (record.key !== this.file?.key || record.serial < this.file.serial) return;
    this.file = record;
    this.draw();
    this.dispatchEvent(new Event("change"));
  }

  async reloadLocal() {
    if (!this.file) return;
    const record = await store.getFile(this.file.key);
    if (record?.key === this.file?.key && record.serial > this.file.serial) this.notify(record, false);
  }

  async edit(key, symbol, present) {
    const saved = await store.changeFile(key, record => {
      const document = editTicker(record.document, symbol, present, this.writer);
      return document === record.document ? record : { ...record, document, dirty: true };
    });
    this.notify(saved);
    this.schedule(200);
  }

  async savePrice(key, history) {
    const saved = await store.changeFile(key, record => {
      const document = updateHistory(record.document, history);
      return document === record.document ? record : { ...record, document, dirty: true };
    });
    this.notify(saved);
  }

  schedule(delay) {
    if (!this.connected || !navigator.onLine) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.sync(), delay);
  }

  async sync() {
    if (!this.connected || !navigator.onLine) return;
    if (this.syncing) { this.again = true; return; }
    this.syncing = true;
    this.draw();
    const { key, serial } = this.file;
    const session = this.session;
    try {
      const saved = await withLock("watchlist.sync." + key, () => synchronize(key, session, store));
      if (saved.serial !== serial) this.notify(saved);
      if (key === this.file.key) { this.failedKey = null; this.message(""); }
    } catch (error) {
      if (key === this.file.key) { this.failedKey = key; this.message(error.message); }
    } finally {
      this.syncing = false;
      this.draw();
      if (this.again) { this.again = false; this.schedule(500); }
    }
  }
}
