#! /usr/bin/env bun

import pkg from "./package.json";
import { runCli } from "./util/cli";

await runCli({
  name: pkg.name,
  description: pkg.description,
  version: pkg.version,
});
