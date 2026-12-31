#!/usr/bin/env node
/** Entry point for the `tern-ts` command. */
import { main } from "./main.js";

main().then((code) => process.exit(code), (e) => {
  process.stderr.write(`tern-ts crashed: ${e?.stack ?? e}\n`);
  process.exit(1);
});
