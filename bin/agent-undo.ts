#!/usr/bin/env -S node
import { runCli } from '../src/interfaces/cli.ts';

const exitCode = await runCli(process.argv.slice(2));
process.exitCode = exitCode;
