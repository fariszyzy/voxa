'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_TARGET = path.resolve(ROOT, '..', 'Voxa', 'resources', 'app.asar');

const EXCLUDE_OVERRIDE_FILES = new Set(['test.js', 'build-local.js', 'README.md']);

function copyRecursive(src, dst, filterFn) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      const s = path.join(src, entry);
      const d = path.join(dst, entry);
      if (filterFn && !filterFn(s, entry)) continue;
      copyRecursive(s, d, filterFn);
    }
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

function buildLocalAsar(targetAsar = DEFAULT_TARGET) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const files = (pkg.build && pkg.build.files) || [
    'main.js',
    'preload.js',
    'index.html',
    'tray.png',
    'package.json',
    'overrides/**',
  ];

  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'voxa-asar-stage-'));
  try {
    for (const pattern of files) {
      if (pattern === 'overrides/**') {
        copyRecursive(
          path.join(ROOT, 'overrides'),
          path.join(stage, 'overrides'),
          (_full, name) => !EXCLUDE_OVERRIDE_FILES.has(name)
        );
      } else {
        const src = path.join(ROOT, pattern);
        const dst = path.join(stage, pattern);
        if (fs.existsSync(src)) {
          copyRecursive(src, dst);
        }
      }
    }

    const asarScript = path.join(ROOT, 'node_modules', '@electron', 'asar', 'bin', 'asar.js');
    const useNodeDirect = fs.existsSync(asarScript);
    const runAsar = (args) =>
      useNodeDirect
        ? cp.spawnSync(process.execPath, [asarScript, ...args], {
            stdio: 'pipe',
            encoding: 'utf8',
          })
        : cp.spawnSync(
            path.join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'asar.cmd' : 'asar'),
            args,
            { stdio: 'pipe', encoding: 'utf8', shell: process.platform === 'win32' }
          );

    const res = runAsar(['pack', stage, targetAsar]);
    if (res.status !== 0) {
      throw new Error(`asar pack failed: ${res.stderr || res.stdout || res.status}`);
    }

    const listRes = runAsar(['list', targetAsar]);
    return {
      targetAsar,
      entries: String(listRes.stdout || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean),
    };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const target = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_TARGET;
  const out = buildLocalAsar(target);
  console.log(`Packed ${out.targetAsar} (${out.entries.length} entries):`);
  for (const e of out.entries) console.log('  ' + e);
}

module.exports = { buildLocalAsar };
