#!/usr/bin/env node
/** Entry point for the `tern-ts` command. */
import { main } from "./main.js";

// Node exits silently, skipping every `finally`, if its event loop runs dry while main() is still
// waiting (seen in benchmark runs: an in-flight fetch was dropped with nothing keeping the loop
// alive). Hold the loop open until main() settles, so a stuck call reaches its own timeout and is
// retried, and say so if the loop ever does run dry.
const keepAlive = setInterval(() => {}, 1 << 30);
process.on("beforeExit", () => process.stderr.write("tern-ts: event loop ran dry before finishing\n"));

main().then((code) => { clearInterval(keepAlive); process.exit(code); }, (e) => {
  process.stderr.write(`tern-ts crashed: ${e?.stack ?? e}\n`);
  process.exit(1);
});
