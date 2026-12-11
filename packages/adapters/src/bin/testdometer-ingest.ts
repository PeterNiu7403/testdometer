#!/usr/bin/env node
import { runIngestCli } from '../parsers.js';

const exitCode = await runIngestCli(process.argv.slice(2));
process.exitCode = exitCode;
