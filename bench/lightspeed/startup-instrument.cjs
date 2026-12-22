// Preloaded by startup-syscalls.mjs only. It counts synchronous fs calls and child-process API calls
// after the hook is installed, then sends one JSON record on fd 3. It never changes Omega source.
const fs = require("node:fs");
const childProcess = require("node:child_process");

const counters = {
  readFileSync: 0,
  statSync: 0,
  lstatSync: 0,
  realpathSync: 0,
  childProcesses: 0,
};

for (const name of ["readFileSync", "statSync", "lstatSync", "realpathSync"]) {
  const original = fs[name];
  fs[name] = function instrumentedSyncFs(...args) {
    counters[name] += 1;
    return original.apply(this, args);
  };
}

for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  const original = childProcess[name];
  childProcess[name] = function instrumentedChildProcess(...args) {
    counters.childProcesses += 1;
    return original.apply(this, args);
  };
}

process.once("exit", () => {
  try {
    fs.writeSync(3, `${JSON.stringify({ kind: "startup-metrics", counters })}\n`);
  } catch {
    // The parent may have closed fd 3 after a timeout.
  }
});
