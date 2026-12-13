import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { piWorkerLaunch } from "../src/pi/pi-worker-launch.js";
import { WorkerProcess } from "../src/worker/worker-process.js";
import { isolatedProcessEnvironment } from "./support/isolated-process-environment.js";

test("Worker error output remains available after its process exits", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "alu-worker-incident-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const worker = new WorkerProcess({
    identity: {
      hostEpoch: "incident-host",
      instanceId: "incident-work",
      runtimeGeneration: 1,
      workerIncarnation: "incident-worker",
    },
    launch: piWorkerLaunch(
      { mode: "coding", cwd: root, agentDir: join(root, "agent"), projectTrusted: false },
      isolatedProcessEnvironment(root),
      fileURLToPath(new URL("./support/stderr-crash-worker.js", import.meta.url)),
    ),
  });
  await once(worker.child, "exit");
  const diagnostic = await worker.incidentStderr(1_000);
  assert.equal(worker.child.exitCode, 23);
  assert.match(diagnostic.stderrTail, /fixture Worker crash detail/u);
  assert.equal(diagnostic.stderrTruncated, false);
});
