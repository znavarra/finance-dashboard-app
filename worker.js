// Runs the Python app inside Pyodide. Two copies run: "main" keeps your files in
// the browser's storage and answers quick requests, and "compute" does full runs
// so the page stays responsive and a run can be stopped by ending the worker.
import { loadPyodide } from "./pyodide/pyodide.mjs";
import { EXTRA_WHEELS } from "./wheels.js";

const role = new URL(self.location.href).searchParams.get("role") || "main";
const PACKAGES = ["numpy", "pydantic", "pillow", "fonttools"];
let ready = null;
let pyodide = null;

self.postProgress = (value) => self.postMessage({ progress: value });

function syncfs(populate) {
  return new Promise((resolve, reject) =>
    pyodide.FS.syncfs(populate, (error) => (error ? reject(error) : resolve())));
}

async function start() {
  pyodide = await loadPyodide({ indexURL: new URL("pyodide/", self.location.href).href });
  const wheels = EXTRA_WHEELS.map((w) => new URL(`wheels/${w}`, self.location.href).href);
  await pyodide.loadPackage([...PACKAGES, ...wheels]);
  console.debug(`[${role}] packages loaded`);
  const app = await (await fetch(new URL("app.zip", self.location.href))).arrayBuffer();
  pyodide.unpackArchive(app, "zip", { extractDir: "/app" });
  console.debug(`[${role}] app unpacked`);

  let dataDir = "/tmp/FinanceDashboard";
  if (role === "main") {
    pyodide.FS.mkdirTree("/persist");
    pyodide.FS.mount(pyodide.FS.filesystems.IDBFS, {}, "/persist");
    await syncfs(true);
    console.debug(`[${role}] storage loaded`);
    dataDir = "/persist/FinanceDashboard";
  }
  await pyodide.runPythonAsync(`
import json, os, sys
sys.path.insert(0, "/app")
from pathlib import Path
from app import config
from app.api import Api
data_dir = Path(${JSON.stringify(dataDir)})
os.environ["FINANCE_DASHBOARD_DATA"] = str(data_dir)
config.ensure_data_dir(data_dir, Path("/app/seed"))
api = Api(data_dir, browser=True)
from js import postProgress
api.progress_callback = lambda value: postProgress(value)

def call(method, args_json):
    if method.startswith("_") or not hasattr(api, method):
        return json.dumps({"ok": False, "problems": [f"Unknown request {method}"]})
    return json.dumps(getattr(api, method)(*json.loads(args_json)))
`);
  console.debug(`[${role}] python ready`);
  if (role === "main") await syncfs(false);
}

const CHANGES_FILES = new Set(["save", "restore", "export", "backup", "calculate", "adopt_full"]);

self.onmessage = async (event) => {
  const { id, method, args } = event.data;
  try {
    ready ??= start();
    await ready;
    if (method === "__ready__") {
      self.postMessage({ id, result: { ok: true } });
      return;
    }
    const call = pyodide.globals.get("call");
    const text = call(method, JSON.stringify(args ?? []));
    call.destroy();
    if (role === "main" && CHANGES_FILES.has(method)) await syncfs(false);
    self.postMessage({ id, result: JSON.parse(text) });
  } catch (error) {
    self.postMessage({ id, error: String(error && error.message ? error.message : error) });
  }
};
