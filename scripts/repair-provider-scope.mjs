import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadPersistedState, persistStateAndSnapshot, resolveStorePaths } from "../src/store.mjs";
import { reconcileProviderScope } from "../src/reconcile.mjs";

const providerId = process.argv[2] || "pirten";
const { stateFile } = resolveStorePaths();
const original = JSON.parse(fs.readFileSync(stateFile, "utf8"));
if (Object.values(original.sessions).some(session => session.inFlightCount > 0)) {
  throw new Error("Wait for current requests to finish before repairing provider scope.");
}
const usageFile = path.join(os.homedir(), ".config", "magpie", "usage.jsonl");
const rows = fs.readFileSync(usageFile, "utf8").split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
const state = loadPersistedState();
const result = reconcileProviderScope(state, rows, providerId);
const backup = `${stateFile}.before-provider-repair-${Date.now()}.bak`;
fs.copyFileSync(stateFile, backup, fs.constants.COPYFILE_EXCL);
persistStateAndSnapshot(state, { providerId });
console.log(JSON.stringify({ backup, ...result }, null, 2));
