#!/usr/bin/env node
import { runWrapCli } from '../wrap.js';

const exitCode = await runWrapCli(process.argv.slice(2));
process.exitCode = exitCode;
