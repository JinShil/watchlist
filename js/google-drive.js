import { emptyWatchlist, parseWatchlist } from "./watchlist-file.js";

const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const SCOPE = "https://www.googleapis.com/auth/drive.file";
const FIELDS = "id,name,version,trashed,mimeType,capabilities(canEdit)";
const LARGE_UPLOAD = 5_000_000;
let libraries;

export function configFrom(values) {
  const clientId = values?.clientId?.trim();
  const project = /^(\d+)(?:-[\w-]+)?\.apps\.googleusercontent\.com$/.exec(clientId || "");
  if (!project || !values?.pickerApiKey?.trim()) return null;
  return { clientId, projectNumber: project[1], pickerApiKey: values.pickerApiKey.trim() };
}

function script(src) {
  return new Promise((resolve, reject) => {
    const tag = document.createElement("script");
    const fail = () => { clearTimeout(timer); tag.remove(); reject(new Error("Couldn’t load Google Drive. Check your connection and retry.")); };
    const timer = setTimeout(fail, 20_000);
    tag.async = true;
    tag.src = src;
    tag.onload = () => { clearTimeout(timer); resolve(); };
    tag.onerror = fail;
    document.head.append(tag);
  });
}

export function loadGoogle() {
  if (!libraries) {
    libraries = Promise.all([
      globalThis.google?.accounts?.oauth2 || script("https://accounts.google.com/gsi/client"),
      globalThis.gapi || script("https://apis.google.com/js/api.js")
    ]).then(() => new Promise((resolve, reject) => {
      const fail = () => reject(new Error("Couldn’t load Google Picker. Check your connection and retry."));
      gapi.load("picker", { callback: resolve, onerror: fail, timeout: 20_000, ontimeout: fail });
    })).catch(error => { libraries = undefined; throw error; });
  }
  return libraries;
}

// Invoke from a click after the libraries are ready, so the browser permits Google's popup.
export function authorize(config, hint) {
  return new Promise((resolve, reject) => {
    const client = google.accounts.oauth2.initTokenClient({
      client_id: config.clientId, scope: SCOPE, include_granted_scopes: false,
      callback: response => {
        if (!response.access_token || !google.accounts.oauth2.hasGrantedAllScopes(response, SCOPE)) {
          reject(new Error("Google Drive access was not granted.")); return;
        }
        resolve(new DriveSession(response.access_token, Date.now() + Number(response.expires_in) * 1000));
      },
      error_callback: error => reject(new Error(error.type === "popup_closed" ? "Google sign-in was closed." :
        "Google sign-in couldn’t open. Allow the Google popup and retry."))
    });
    client.requestAccessToken(hint ? { login_hint: hint, prompt: "" } : { prompt: "select_account" });
  });
}

export function chooseDriveItem(config, session, folder) {
  return new Promise((resolve, reject) => {
    const picker = google.picker;
    const view = new picker.DocsView(picker.ViewId.DOCS).setIncludeFolders(true);
    if (folder) view.setSelectFolderEnabled(true).setMimeTypes("application/vnd.google-apps.folder");
    else view.setMimeTypes("application/json,text/plain,application/octet-stream");
    const dialog = new picker.PickerBuilder().addView(view).setAppId(config.projectNumber)
      .setDeveloperKey(config.pickerApiKey).setOAuthToken(session.token).setOrigin(location.origin)
      .setTitle(folder ? "Choose a folder for your watchlist" : "Open a watchlist JSON file")
      .setCallback(data => {
        if (data.action === picker.Action.PICKED) {
          const item = data.docs[0];
          resolve({ fileId: item.id, resourceKey: item.resourceKey || "" });
        } else if (data.action === picker.Action.CANCEL) resolve(null);
        else if (data.action === "error") reject(new Error("Google Picker couldn’t open this selection."));
      }).build();
    dialog.setVisible(true);
  });
}

export class DriveSession {
  constructor(token, expiresAt) {
    this.token = token;
    this.expiresAt = expiresAt;
    this.account = "";
    this.email = "";
  }

  get authorized() { return Date.now() + 10_000 < this.expiresAt; }

  async request(url, options = {}, file) {
    if (!this.authorized) throw new Error("Reconnect to Google Drive to sync.");
    if (new URL(url).origin !== "https://www.googleapis.com") throw new Error("Unexpected Drive upload address.");
    const headers = new Headers(options.headers);
    headers.set("Authorization", "Bearer " + this.token);
    if (file?.resourceKey) headers.set("X-Goog-Drive-Resource-Keys", file.fileId + "/" + file.resourceKey);
    let response;
    try {
      response = await fetch(url, { ...options, headers, cache: "no-store", credentials: "omit",
        referrerPolicy: "no-referrer", signal: AbortSignal.timeout(90_000) });
    } catch { throw new Error("Couldn’t reach Google Drive. Check your connection and retry."); }
    if (response.ok) return response;
    const reason = (await response.json().catch(() => null))?.error?.message;
    if (response.status === 401) this.expiresAt = 0;
    const messages = { 401: "Reconnect to Google Drive to sync.", 404: "The Drive file is missing or inaccessible. Reopen it or choose another file.",
      429: "Google Drive is busy. Your changes can sync later." };
    const error = new Error(messages[response.status] || reason || "Google Drive couldn’t complete the request.");
    error.status = response.status;
    throw error;
  }

  async identify() {
    const { user } = await (await this.request(API + "/about?fields=user(permissionId,emailAddress)")).json();
    if (!user?.permissionId) throw new Error("Google couldn’t identify this Drive account.");
    this.account = user.permissionId;
    this.email = user.emailAddress || "";
    return this;
  }

  async metadata(file) {
    const url = API + "/files/" + encodeURIComponent(file.fileId) + "?supportsAllDrives=true&fields=" + FIELDS;
    const meta = await (await this.request(url, {}, file)).json();
    if (meta.trashed || !meta.capabilities?.canEdit) throw new Error("This file is in Trash or read-only. Reopen a writable watchlist.");
    if (!meta.version || meta.mimeType?.startsWith("application/vnd.google-apps.")) throw new Error("Choose a watchlist JSON file.");
    return meta;
  }

  async download(file) {
    const url = API + "/files/" + encodeURIComponent(file.fileId) + "?alt=media&supportsAllDrives=true";
    return parseWatchlist(await (await this.request(url, {}, file)).text());
  }

  async newId() {
    const result = await (await this.request(API + "/files/generateIds?count=1&space=drive")).json();
    if (!result.ids?.[0]) throw new Error("Google couldn’t allocate a watchlist file.");
    return result.ids[0];
  }

  async create(fileId, name, folder) {
    const boundary = "watchlist_" + crypto.randomUUID();
    const meta = { id: fileId, name, parents: [folder.fileId], mimeType: "application/json" };
    const body = [JSON.stringify(meta), JSON.stringify(emptyWatchlist())]
      .map(part => "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + part + "\r\n")
      .join("") + "--" + boundary + "--\r\n";
    try {
      await this.request(UPLOAD + "/files?uploadType=multipart&supportsAllDrives=true&fields=id", {
        method: "POST", headers: { "Content-Type": "multipart/related; boundary=" + boundary }, body
      }, folder);
    } catch (error) {
      // A previous attempt with this pre-generated ID may already have committed.
      if (error.status !== 409) throw error;
    }
    return { fileId, resourceKey: "" };
  }

  async upload(file, document) {
    const url = UPLOAD + "/files/" + encodeURIComponent(file.fileId) + "?supportsAllDrives=true&fields=id,name,version";
    const body = new Blob([JSON.stringify(document)], { type: "application/json" });
    if (body.size <= LARGE_UPLOAD) {
      return (await this.request(url + "&uploadType=media", { method: "PATCH", body }, file)).json();
    }
    const start = await this.request(url + "&uploadType=resumable", { method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Upload-Content-Type": "application/json",
        "X-Upload-Content-Length": String(body.size) }, body: "{}" }, file);
    const location = start.headers.get("Location");
    if (!location) throw new Error("Google didn’t return an upload session. Retry sync.");
    return (await this.request(location, { method: "PUT", body }, file)).json();
  }
}
