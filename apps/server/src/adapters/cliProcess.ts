import type { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

// cross-spawn keeps the native argv behavior for executables and handles Windows batch shims.
export const spawnCli = createRequire(import.meta.url)('cross-spawn') as typeof spawn;
