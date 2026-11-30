import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { killProcessTree } from '../adapters/agentAdapters.js';
import type { VerificationResult } from '../types.js';

const MAX_OUTPUT_CHARS = 24_000;

function capOutput(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_OUTPUT_CHARS) return trimmed;
  const head = trimmed.slice(0, 8_000);
  const tail = trimmed.slice(-14_000);
  return `${head}\n\n... [输出已截断，共 ${trimmed.length} 字符] ...\n\n${tail}`;
}

export function runVerificationCommand(params: {
  command: string;
  workingDir: string;
  timeoutSec?: number;
}): Promise<VerificationResult> {
  const { command, workingDir } = params;
  const timeoutSec = Math.min(600, Math.max(5, params.timeoutSec ?? 180));
  const startedMs = Date.now();
  const id = `verify-${crypto.randomBytes(4).toString('hex')}`;

  return new Promise<VerificationResult>((resolve) => {
    const isWin = process.platform === 'win32';
    const shellBin = isWin ? 'powershell.exe' : '/bin/sh';
    const wrappedWinCommand = `$LASTEXITCODE = 0; & { ${command} }; if (-not $?) { exit $(if ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }) }; if ($LASTEXITCODE) { exit $LASTEXITCODE }`;
    const shellArgs = isWin
      ? ['-NoProfile', '-NonInteractive', '-Command', wrappedWinCommand]
      : ['-lc', command];

    const child = spawn(shellBin, shellArgs, {
      cwd: workingDir,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CI: 'true', NO_COLOR: '1', FORCE_COLOR: '0' }
    });

    let combined = '';
    let timedOut = false;

    const append = (chunk: string) => {
      combined += chunk;
      if (combined.length > MAX_OUTPUT_CHARS * 4) {
        combined = `${combined.slice(0, 12_000)}\n... [实时日志过长，已保留首尾] ...\n${combined.slice(-24_000)}`;
      }
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);

    const timer = setTimeout(() => {
      timedOut = true;
      append(`\n[AIWork 验收门禁] 执行超时（>${timeoutSec}s），已终止进程树。\n`);
      killProcessTree(child);
    }, timeoutSec * 1000);

    const finish = (code: number | null) => {
      clearTimeout(timer);
      const durationMs = Math.max(0, Date.now() - startedMs);
      const status: VerificationResult['status'] = timedOut
        ? 'timeout'
        : code === 0
          ? 'passed'
          : 'failed';
      resolve({
        id,
        command,
        workingDir,
        status,
        exitCode: timedOut ? 124 : code,
        durationMs,
        output: capOutput(combined),
        artifactId: null,
        ranAt: new Date().toISOString()
      });
    };

    child.once('error', (err) => {
      append(`\n[AIWork 验收门禁] 无法启动命令：${err.message}\n`);
      finish(1);
    });
    child.once('close', (code) => finish(code));
  });
}
