#! /usr/bin/env bun

// Set rootDir before any framework code loads actions
import "./index";

import { runCli } from "keryx";
import pkg from "./package.json";

await runCli({
  name: pkg.name,
  description: pkg.description,
  version: pkg.version,
});
