// Gives the page the same window.pywebview.api the desktop app has, backed by
// Python running in web workers.
"use strict";

(() => {
  const status = document.createElement("div");
  status.id = "boot";
  status.innerHTML =
    '<div class="boot-card"><strong>Finance Dashboard</strong>' +
    '<p id="boot-text">Starting Python. The first time takes a while while about 30 MB downloads, then it works offline.</p></div>';
  document.addEventListener("DOMContentLoaded", () => document.body.append(status));

  class Worker2 {
    constructor(role) {
      this.role = role;
      this.pending = new Map();
      this.next = 0;
      this.onprogress = null;
      this.start();
    }

    start() {
      this.worker = new Worker(`worker.js?role=${this.role}`, { type: "module" });
      this.worker.onmessage = (event) => {
        const { id, result, error, progress } = event.data;
        if (progress !== undefined) {
          if (this.onprogress) this.onprogress(progress);
          return;
        }
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        if (error) entry.reject(new Error(error));
        else entry.resolve(result);
      };
    }

    get busy() {
      return this.pending.size > 0;
    }

    call(method, args = []) {
      const id = ++this.next;
      return new Promise((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        this.worker.postMessage({ id, method, args });
      });
    }

    restart() {
      this.worker.terminate();
      for (const entry of this.pending.values()) entry.resolve({ ok: true, cancelled: true });
      this.pending.clear();
      this.start();
    }
  }

  const main = new Worker2("main");
  let compute = new Worker2("compute");
  if (location.hostname === "localhost") window.financeWorkers = { main, compute };  // testing only
  compute.onprogress = (value) => window.setProgress && window.setProgress(value);
  let refineCount = 0;

  function base64ToBlob(data, type) {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    return new Blob([bytes], { type });
  }

  async function deliver(files) {
    // On iPhone the share sheet can save to Files or send anywhere. Elsewhere, download.
    const list = files.map(({ blob, name }) => new File([blob], name, { type: blob.type }));
    if (navigator.canShare && navigator.canShare({ files: list })) {
      try {
        await navigator.share({ files: list });
        return true;
      } catch (error) {
        if (error && error.name === "AbortError") return false;
      }
    }
    for (const file of list) {
      const link = document.createElement("a");
      link.href = URL.createObjectURL(file);
      link.download = file.name;
      document.body.append(link);
      link.click();
      setTimeout(() => { URL.revokeObjectURL(link.href); link.remove(); }, 2000);
    }
    return true;
  }

  const handlers = {
    async refine(raw, basis, dark) {
      const mine = ++refineCount;
      if (compute.busy) {
        compute.restart();
        compute.onprogress = (value) => window.setProgress && window.setProgress(value);
      }
      const computed = await compute.call("compute_full", [raw]);
      if (mine !== refineCount || computed.cancelled) return { ok: true, cancelled: true };
      if (!computed.ok) return computed;
      return main.call("adopt_full", [raw, computed.run, basis, dark]);
    },
    sweep(...args) {
      return compute.call("sweep", args);
    },
    async export(raw, basis, option, images) {
      const made = await main.call("export", [raw, basis, option, images]);
      if (!made.ok) return made;
      const files = await main.call("export_files", [made.folder]);
      if (!files.ok) return files;
      await deliver([
        { blob: base64ToBlob(files.pdf, "application/pdf"), name: `finance-report-${files.name}.pdf` },
        { blob: base64ToBlob(files.tables, "application/zip"), name: `finance-tables-${files.name}.zip` },
      ]);
      return { ok: true, shared: true, name: files.name };
    },
    async backup() {
      const made = await main.call("backup", []);
      if (!made.ok) return made;
      await deliver([{ blob: base64ToBlob(made.data, "application/zip"), name: made.name }]);
      return { ok: true, shared: true, name: made.name };
    },
    open_folder() {
      return null;
    },
    finish() {
      return null;
    },
  };

  window.pywebview = {
    platform: "web",
    api: new Proxy({}, {
      get: (_, name) => async (...args) =>
        handlers[name] ? handlers[name](...args) : main.call(name, args),
    }),
  };

  async function boot() {
    try {
      await Promise.all([main.call("__ready__"), compute.call("__ready__")]);
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
      status.remove();
      window.dispatchEvent(new Event("pywebviewready"));
    } catch (error) {
      document.getElementById("boot-text").textContent = `Could not start: ${error.message}`;
    }
  }

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
  window.addEventListener("load", boot);
})();
