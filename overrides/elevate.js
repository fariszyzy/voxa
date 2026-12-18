'use strict';

const cp = require('child_process');

const ELEVATED_ATTEMPT_FLAG = '--voxa-elevated-attempt';
const NO_ELEVATE_FLAG = '--no-elevate';

// Windows Well-Known Mandatory Integrity Level SIDs:
// S-1-16-12288 = High Mandatory Level (Elevated Admin)
// S-1-16-16384 = System Mandatory Level
const HIGH_OR_SYSTEM_IL_RE = /S-1-16-(?:12288|16384)\b/i;

function isElevatedWin32(opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform !== 'win32') return true;
  const execFileSync = opts.execFileSync || cp.execFileSync;

  try {
    const out = String(
      execFileSync('whoami.exe', ['/groups'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    );
    return HIGH_OR_SYSTEM_IL_RE.test(out);
  } catch {
    try {
      execFileSync('net.exe', ['session'], {
        windowsHide: true,
        timeout: 5000,
        stdio: 'ignore',
      });
      return true;
    } catch {
      return false;
    }
  }
}

function shouldSkipElevation(argv = process.argv, env = process.env) {
  const list = Array.isArray(argv) ? argv : [];
  if (list.includes(NO_ELEVATE_FLAG) || list.includes(ELEVATED_ATTEMPT_FLAG)) {
    return true;
  }
  if (env && (env.VOXA_NO_ELEVATE === '1' || env.VOXA_NO_ELEVATE === 'true')) {
    return true;
  }
  return false;
}

function buildElevatedLaunchSpec(
  execPath = process.execPath,
  argv = process.argv,
  cwd = process.cwd()
) {
  const rawArgs = Array.isArray(argv) ? argv.slice(1) : [];
  const filtered = rawArgs.filter((a) => a !== ELEVATED_ATTEMPT_FLAG);
  filtered.push(ELEVATED_ATTEMPT_FLAG);
  return {
    exe: execPath,
    args: filtered,
    cwd,
  };
}

function relaunchElevated(opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform !== 'win32') {
    return { launched: false, error: 'not-win32' };
  }

  const spawnSync = opts.spawnSync || cp.spawnSync;
  const spec = buildElevatedLaunchSpec(
    opts.execPath || process.execPath,
    opts.argv || process.argv,
    opts.cwd || process.cwd()
  );

  // Pass paths and arguments through environment variables to avoid cmd/PS escaping issues.
  const psScript = [
    '$ErrorActionPreference = "Stop"',
    '$exe = $env:VOXA_ELEV_EXE',
    '$cwd = $env:VOXA_ELEV_CWD',
    '$argsArr = @()',
    'if ($env:VOXA_ELEV_ARGS_JSON) {',
    '  $parsed = ConvertFrom-Json $env:VOXA_ELEV_ARGS_JSON',
    '  if ($parsed -is [array]) { $argsArr = @($parsed) } elseif ($null -ne $parsed) { $argsArr = @($parsed) }',
    '}',
    '$quoted = @()',
    'foreach ($a in $argsArr) {',
    '  $s = [string]$a',
    '  $quoted += (\'"\' + ($s -replace \'"\', \'\\"\') + \'"\')',
    '}',
    '$sp = @{ FilePath = $exe; Verb = "RunAs"; WorkingDirectory = $cwd }',
    'if ($quoted.Count -gt 0) { $sp.ArgumentList = $quoted }',
    'Start-Process @sp',
  ].join('; ');

  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
    {
      windowsHide: true,
      timeout: 30000,
      encoding: 'utf8',
      env: {
        ...(opts.env || process.env),
        VOXA_ELEV_EXE: spec.exe,
        VOXA_ELEV_CWD: spec.cwd,
        VOXA_ELEV_ARGS_JSON: JSON.stringify(spec.args),
      },
    }
  );

  if (res && res.status === 0 && !res.error) {
    return { launched: true, spec };
  }

  const errMsg =
    (res && res.error && res.error.message) ||
    (res && res.stderr && String(res.stderr).trim()) ||
    `exit ${res ? res.status : 'unknown'}`;
  return { launched: false, error: errMsg, spec };
}

function ensureElevatedOrContinue(opts = {}) {
  const platform = opts.platform || process.platform;
  const argv = opts.argv || process.argv;
  const env = opts.env || process.env;
  const exitFn = opts.exitFn || ((code) => process.exit(code));
  const logFn = opts.logFn || ((msg) => console.warn('[voxa-overrides]', msg));

  if (platform !== 'win32') {
    return { elevated: true, relaunched: false, skipped: true };
  }

  const elevated = (opts.isElevatedWin32 || isElevatedWin32)(opts);
  if (elevated) {
    return { elevated: true, relaunched: false, skipped: false };
  }

  if (shouldSkipElevation(argv, env)) {
    return { elevated: false, relaunched: false, skipped: true };
  }

  const r = (opts.relaunchElevated || relaunchElevated)(opts);
  if (r.launched) {
    exitFn(0);
    return { elevated: false, relaunched: true, skipped: false };
  }

  logFn(`Elevation declined or failed (${r.error}); continuing at standard integrity.`);
  return { elevated: false, relaunched: false, skipped: false, error: r.error };
}

module.exports = {
  ELEVATED_ATTEMPT_FLAG,
  NO_ELEVATE_FLAG,
  HIGH_OR_SYSTEM_IL_RE,
  isElevatedWin32,
  shouldSkipElevation,
  buildElevatedLaunchSpec,
  relaunchElevated,
  ensureElevatedOrContinue,
};
