import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadPersistedState, persistStateAndSnapshot, resolveStorePaths } from "../src/store.mjs";
import { reconcileCodexSessions } from "../src/reconcile.mjs";

const { stateFile } = resolveStorePaths();
if (!fs.existsSync(stateFile)) throw new Error("No local session state to repair.");
const original = JSON.parse(fs.readFileSync(stateFile, "utf8"));
if (Object.values(original.sessions).some(session => session.inFlightCount > 0)) {
  throw new Error("Wait for current requests to finish before repairing session counts.");
}
const state = loadPersistedState();
const corrected = reconcileCodexSessions(state, path.join(os.homedir(), ".codex"));
const backup = `${stateFile}.before-repair-${Date.now()}.bak`;
fs.copyFileSync(stateFile, backup, fs.constants.COPYFILE_EXCL);
persistStateAndSnapshot(state);
console.log(JSON.stringify({ backup, corrected: corrected.map(id => ({
  id,
  title: state.sessions[id].title,
  userMessages: state.sessions[id].userTurns,
  completedRounds: state.sessions[id].conservativeRounds,
  requestAttempts: state.sessions[id].totalCalls
})) }, null, 2));
