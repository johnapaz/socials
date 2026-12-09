// Resolves Playwright from the project if installed there, otherwise from the global install
// (cloud containers ship one with a matching browser). CI installs it with `npm i --no-save`.
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
let playwright;
try {
  playwright = require('playwright');
} catch {
  playwright = require(join(execSync('npm root -g').toString().trim(), 'playwright'));
}
export const { chromium } = playwright;
