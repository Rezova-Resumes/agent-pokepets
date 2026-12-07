// Runs a prepare in the given repository and SIGKILLs itself during the build, so no cleanup
// code runs: the state a crash, a force-quit or a power cut leaves behind.
//   node test/fixtures/release-kill.mjs <repo>

import fs from "node:fs";
import path from "node:path";
import { prepare } from "../../scripts/lib/release-core.mjs";
import { FakeGitHub } from "./fake-github.mjs";

const root = process.argv[2];
await prepare(
  {
    root,
    github: new FakeGitHub(),
    install: async () => {},
    build: async ({ out }) => {
      fs.writeFileSync(path.join(out, "half-built.zip"), "partial");
      process.kill(process.pid, "SIGKILL");
      await new Promise(() => {});
    },
    confirm: async () => true,
    log: () => {},
  },
  "patch",
);
