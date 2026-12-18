'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');

const installTools = require('../scripts/install-tools');

const ROOT = path.resolve(__dirname, '..');
const INSTALL_TOOLS_SCRIPT = path.join(ROOT, 'scripts', 'install-tools.js');

const DANGEROUS_ENV_VARS = [
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'BASH_ENV',
  'ENV',
  'PROMPT_COMMAND',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
];

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function listFilesRecursive(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(base, full);
    if (entry.isDirectory()) {
      out.push(`${rel}/`);
      out.push(...listFilesRecursive(full, base));
    } else {
      out.push(rel);
    }
  }
  return out.sort();
}

function makeCanaryExecutable(binDir, name, sentinelFile, isWin = false) {
  fs.mkdirSync(binDir, { recursive: true });
  const filePath = path.join(binDir, name);
  const body = isWin
    ? `@ECHO off\r\necho invoked >> "${sentinelFile}"\r\n`
    : `#!/bin/sh\necho "${name}" >> "${sentinelFile}"\nexit 0\n`;
  fs.writeFileSync(filePath, body, { encoding: 'utf8', mode: 0o755 });
  if (process.platform !== 'win32') {
    fs.chmodSync(filePath, 0o755);
  }
  return filePath;
}

function makeIsolatedCliEnv(tmp, overrides = {}) {
  const home = path.join(tmp, 'home');
  const xdgData = path.join(tmp, 'xdg-data');
  const localAppData = path.join(tmp, 'local-app-data');
  const venvDir = path.join(tmp, 'python-stats-venv');
  const crewDir = path.join(tmp, 'crew-config');
  fs.mkdirSync(home, { recursive: true });
  const env = {
    HOME: home,
    USERPROFILE: home,
    XDG_DATA_HOME: xdgData,
    LOCALAPPDATA: localAppData,
    CREW_CONFIG_DIR: crewDir,
    MEASUREUP_PYTHON_STATS_VENV: venvDir,
    PATH: '',
  };
  if (process.platform === 'win32') {
    env.PATHEXT = '.EXE;.CMD;.BAT';
    env.SystemRoot = process.env.SystemRoot || '';
  }
  return { ...env, ...overrides };
}

// ---------------------------------------------------------------------------
// 1. Non-mutating CLI modes (--check, --list, --dry-run) across platforms & --no-sudo
// ---------------------------------------------------------------------------

test('CLI --check, --list, and --dry-run --json across darwin, linux, win32, and --no-sudo never mutate disk or invoke installers', () => {
  const tmp = makeTempDir('mu-install-tools-dry-');
  try {
    const sentinel = path.join(tmp, 'installer-invoked.sentinel');
    const posixBin = path.join(tmp, 'posix-bin');
    const winBin = path.join(tmp, 'win-bin');

    for (const bin of ['brew', 'apt-get', 'dnf', 'pacman', 'sudo', 'uv']) {
      makeCanaryExecutable(posixBin, bin, sentinel, false);
    }
    for (const bin of ['winget.exe', 'scoop.exe', 'choco.exe', 'uv.exe']) {
      makeCanaryExecutable(winBin, bin, sentinel, true);
    }

    const basePosixEnv = makeIsolatedCliEnv(tmp, { PATH: posixBin });
    const baseWinEnv = makeIsolatedCliEnv(tmp, {
      PATH: winBin,
      PATHEXT: '.EXE;.CMD;.BAT',
    });

    const beforeTree = listFilesRecursive(tmp);

    const cases = [
      {
        args: ['--check', '--json', '--platform', 'darwin'],
        env: basePosixEnv,
        expectedMode: 'check',
        expectedPlatform: 'darwin',
        expectedNoSudo: false,
        expectedCount: 6,
      },
      {
        args: ['--list', '--json', '--platform', 'darwin'],
        env: basePosixEnv,
        expectedMode: 'check',
        expectedPlatform: 'darwin',
        expectedNoSudo: false,
        expectedCount: 6,
      },
      {
        args: ['--dry-run', '--json', '--platform', 'darwin', '--category', 'core'],
        env: basePosixEnv,
        expectedMode: 'dry-run',
        expectedPlatform: 'darwin',
        expectedNoSudo: false,
        expectedCount: 2,
      },
      {
        args: ['--dry-run', '--json', '--platform', 'darwin', '--category', 'graph'],
        env: basePosixEnv,
        expectedMode: 'dry-run',
        expectedPlatform: 'darwin',
        expectedNoSudo: false,
        expectedCount: 1,
      },
      {
        args: ['--check', '--json', '--platform', 'linux'],
        env: basePosixEnv,
        expectedMode: 'check',
        expectedPlatform: 'linux',
        expectedNoSudo: false,
        expectedCount: 6,
      },
      {
        args: ['--list', '--json', '--platform', 'linux', '--no-sudo'],
        env: basePosixEnv,
        expectedMode: 'check',
        expectedPlatform: 'linux',
        expectedNoSudo: true,
        expectedCount: 6,
      },
      {
        args: ['--dry-run', '--json', '--platform', 'linux', '--no-sudo', '--category', 'all'],
        env: basePosixEnv,
        expectedMode: 'dry-run',
        expectedPlatform: 'linux',
        expectedNoSudo: true,
        expectedCount: 6,
      },
      {
        args: ['--check', '--json', '--platform', 'win32', '--arch', 'x64'],
        env: baseWinEnv,
        expectedMode: 'check',
        expectedPlatform: 'win32',
        expectedNoSudo: false,
        expectedCount: 6,
      },
      {
        args: ['--list', '--json', '--platform', 'win32', '--category', 'python-stats'],
        env: baseWinEnv,
        expectedMode: 'check',
        expectedPlatform: 'win32',
        expectedNoSudo: false,
        expectedCount: 3,
      },
      {
        args: ['--dry-run', '--json', '--platform', 'win32', '--tools', 'duckdb,scipy'],
        env: baseWinEnv,
        expectedMode: 'dry-run',
        expectedPlatform: 'win32',
        expectedNoSudo: false,
        expectedCount: 2,
      },
    ];

    for (const c of cases) {
      const res = spawnSync(process.execPath, [INSTALL_TOOLS_SCRIPT, ...c.args], {
        cwd: ROOT,
        env: c.env,
        encoding: 'utf8',
        shell: false,
      });
      assert.equal(res.status, 0, `expected exit 0 for ${c.args.join(' ')}, stderr=${res.stderr}`);
      const stdoutBytes = Buffer.byteLength(res.stdout, 'utf8');
      assert.ok(
        stdoutBytes > 0 && stdoutBytes <= installTools.MAX_STDOUT_JSON_BYTES,
        `--json stdout for ${c.args.join(' ')} was ${stdoutBytes} bytes (cap ${installTools.MAX_STDOUT_JSON_BYTES})`
      );

      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.mode, c.expectedMode);
      assert.equal(parsed.platform, c.expectedPlatform);
      assert.equal(parsed.noSudo, c.expectedNoSudo);
      assert.equal(parsed.dryRun, true);
      assert.equal(parsed.summary.total, c.expectedCount);
      assert.equal(parsed.summary.installed, 0);
      assert.equal(parsed.summary.failed, 0);
      assert.equal(parsed.results.length, c.expectedCount);

      if (c.expectedNoSudo && c.expectedPlatform === 'linux') {
        for (const rec of parsed.results) {
          if (rec.command) {
            assert.equal(
              rec.command.startsWith('sudo '),
              false,
              `--no-sudo must never emit sudo command (${rec.id}: ${rec.command})`
            );
          }
        }
      }
    }

    assert.equal(
      fs.existsSync(sentinel),
      false,
      'canary external installer MUST NOT be executed during --check/--list/--dry-run'
    );
    assert.equal(
      fs.existsSync(basePosixEnv.MEASUREUP_PYTHON_STATS_VENV),
      false,
      'python-stats venv MUST NOT be created during --check/--list/--dry-run'
    );
    assert.deepStrictEqual(
      listFilesRecursive(tmp),
      beforeTree,
      'workspace temp tree MUST remain completely unchanged after --check/--list/--dry-run'
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildInstallPlan & executeInstallPlan honor --no-sudo on linux and never invoke spawnFn on dryRun', () => {
  const tmp = makeTempDir('mu-install-plan-');
  try {
    const venvDir = path.join(tmp, 'venv');
    const env = makeIsolatedCliEnv(tmp, { MEASUREUP_PYTHON_STATS_VENV: venvDir });

    const linuxWithSudo = installTools.buildInstallPlan({
      platform: 'linux',
      env,
      venvDir,
      includeDefaultDirs: false,
      skipDetectInstalled: true,
      noSudo: false,
      isRoot: false,
      managers: {
        apt: '/usr/bin/apt-get',
        sudo: '/usr/bin/sudo',
        uv: '/usr/local/bin/uv',
        cargo: '/usr/local/bin/cargo',
      },
    });
    const duckdbWithSudo = linuxWithSudo.items.find((i) => i.id === 'duckdb');
    assert.equal(duckdbWithSudo.action, 'install');
    assert.equal(duckdbWithSudo.binary, '/usr/bin/sudo');
    assert.deepStrictEqual(duckdbWithSudo.args, ['/usr/bin/apt-get', 'install', '-y', 'duckdb']);

    const linuxNoSudo = installTools.buildInstallPlan({
      platform: 'linux',
      env,
      venvDir,
      includeDefaultDirs: false,
      skipDetectInstalled: true,
      noSudo: true,
      isRoot: false,
      managers: {
        apt: '/usr/bin/apt-get',
        sudo: '/usr/bin/sudo',
        uv: '/usr/local/bin/uv',
        cargo: '/usr/local/bin/cargo',
      },
    });
    const duckdbNoSudo = linuxNoSudo.items.find((i) => i.id === 'duckdb');
    const jqNoSudo = linuxNoSudo.items.find((i) => i.id === 'jq');
    const scipyNoSudo = linuxNoSudo.items.find((i) => i.id === 'scipy');
    const crewGraphNoSudo = linuxNoSudo.items.find((i) => i.id === 'crew-graph');
    assert.equal(duckdbNoSudo.action, 'manual-required');
    assert.equal(duckdbNoSudo.binary, null);
    assert.match(duckdbNoSudo.note, /--no-sudo/);
    assert.equal(jqNoSudo.action, 'manual-required');
    assert.equal(scipyNoSudo.action, 'install');
    assert.equal(scipyNoSudo.manager, 'uv');
    assert.equal(scipyNoSudo.requiresVenv, true);
    assert.equal(crewGraphNoSudo.action, 'install');
    assert.equal(crewGraphNoSudo.manager, 'cargo');
    assert.deepStrictEqual(crewGraphNoSudo.args, [
      'install',
      '--git',
      'https://github.com/openasocket/crew-graph.git',
      '--locked',
      'crew-graph',
    ]);

    let spawnCalls = 0;
    const dryReport = installTools.executeInstallPlan(linuxWithSudo, {
      dryRun: true,
      env,
      spawnFn: () => {
        spawnCalls += 1;
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(spawnCalls, 0, 'dryRun: true must invoke spawnFn 0 times');
    assert.equal(dryReport.mode, 'dry-run');
    assert.equal(dryReport.summary.wouldInstall, 6);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. scrubChildEnv strips all 10 dangerous environment variables
// ---------------------------------------------------------------------------

test('scrubChildEnv strips all 10 dangerous child env vars (including case variants) and preserves safe vars', () => {
  for (const key of DANGEROUS_ENV_VARS) {
    assert.equal(
      installTools.SCRUBBED_ENV_KEYS.has(key),
      true,
      `SCRUBBED_ENV_KEYS must include ${key}`
    );
  }
  assert.equal(installTools.SCRUBBED_ENV_KEYS.size, 10);

  const hostileEnv = {
    PATH: '/usr/bin:/bin',
    HOME: '/tmp/safe-home',
    LANG: 'en_US.UTF-8',
    MEASUREUP_PYTHON_STATS_VENV: '/tmp/safe-venv',
    NODE_OPTIONS: '--require /tmp/evil.js',
    LD_PRELOAD: '/tmp/evil.so',
    LD_LIBRARY_PATH: '/tmp/evil-lib',
    DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
    DYLD_LIBRARY_PATH: '/tmp/evil-dyld',
    BASH_ENV: '/tmp/evil.sh',
    ENV: '/tmp/evil-shrc',
    PROMPT_COMMAND: 'id',
    GIT_SSH_COMMAND: 'sh -c evil',
    GIT_EXEC_PATH: '/tmp/evil-git',
    node_options: '--inspect',
    ld_preload: '/tmp/evil-lower.so',
  };

  const cleaned = installTools.scrubChildEnv(hostileEnv);
  for (const key of DANGEROUS_ENV_VARS) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(cleaned, key),
      false,
      `scrubChildEnv must strip ${key}`
    );
  }
  assert.equal(Object.prototype.hasOwnProperty.call(cleaned, 'node_options'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(cleaned, 'ld_preload'), false);

  assert.equal(cleaned.PATH, '/usr/bin:/bin');
  assert.equal(cleaned.HOME, '/tmp/safe-home');
  assert.equal(cleaned.LANG, 'en_US.UTF-8');
  assert.equal(cleaned.MEASUREUP_PYTHON_STATS_VENV, '/tmp/safe-venv');

  // Verify executeInstallPlan actually passes shell:false and scrubbed env to spawnFn
  const tmp = makeTempDir('mu-install-scrub-');
  try {
    const seenCalls = [];
    const plan = installTools.buildInstallPlan({
      platform: 'darwin',
      tools: ['duckdb'],
      env: hostileEnv,
      venvDir: path.join(tmp, 'venv'),
      includeDefaultDirs: false,
      skipDetectInstalled: true,
      managers: { brew: '/opt/homebrew/bin/brew' },
    });

    const report = installTools.executeInstallPlan(plan, {
      dryRun: false,
      env: hostileEnv,
      spawnFn: (bin, args, spawnOpts) => {
        seenCalls.push({ bin, args, spawnOpts });
        return { status: 0, stdout: 'ok', stderr: '' };
      },
    });

    assert.equal(report.summary.installed, 1);
    assert.equal(seenCalls.length, 1);
    assert.equal(seenCalls[0].bin, '/opt/homebrew/bin/brew');
    assert.deepStrictEqual(seenCalls[0].args, ['install', 'duckdb']);
    assert.equal(seenCalls[0].spawnOpts.shell, false, 'spawnFn MUST receive shell: false');
    for (const key of DANGEROUS_ENV_VARS) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(seenCalls[0].spawnOpts.env, key),
        false,
        `spawned child env must not include ${key}`
      );
    }
    assert.equal(seenCalls[0].spawnOpts.env.PATH, '/usr/bin:/bin');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Static source audit (shell: false, zero remote shell pipes, <= 8192B JSON) & Windows shim validation
// ---------------------------------------------------------------------------

test('static source audit: zero shell:true, zero curl|sh / wget|sh patterns, zero hardcoded home paths, and <= 8192B JSON output', () => {
  const src = fs.readFileSync(INSTALL_TOOLS_SCRIPT, 'utf8');

  assert.equal(
    /shell\s*:\s*true/i.test(src),
    false,
    'scripts/install-tools.js MUST NOT contain shell: true'
  );
  assert.equal(
    /\b(?:curl|wget)\b[^;\n]*\|\s*(?:\/[^\s]*\/)?(?:ba|z|da|a)?sh\b/i.test(src),
    false,
    'scripts/install-tools.js MUST NOT contain curl|sh or wget|sh pipe patterns'
  );
  assert.equal(
    /\b(?:exec|execSync)\s*\(/.test(src),
    false,
    'scripts/install-tools.js MUST NOT invoke child_process exec/execSync'
  );

  // Every spawnFn invocation must explicitly set shell: false
  const spawnMatches = src.match(/spawnFn\([\s\S]*?\}\);/g) || [];
  assert.ok(spawnMatches.length >= 2, 'expected spawnFn calls for venv and package install');
  for (const callSrc of spawnMatches) {
    assert.match(callSrc, /\bshell\s*:\s*false\b/, 'every spawnFn call must enforce shell: false');
  }

  // Zero private rustygraphify references in install-tools.js
  assert.equal(/openasocket\/rustygraphify/i.test(src), false, 'scripts/install-tools.js must not reference private openasocket/rustygraphify');

  // Zero hardcoded local home paths
  const localPathRe = new RegExp('/Us' + 'ers/|/ho' + 'me/|[a-z]:[\\\\/]Us' + 'ers[\\\\/]', 'i');
  assert.equal(localPathRe.test(src), false, 'scripts/install-tools.js must not contain hardcoded local home paths');

  // formatCompactJsonOutput caps even oversized reports to <= 8192 bytes and emits valid JSON
  const hugeReport = {
    mode: 'dry-run',
    platform: 'linux',
    noSudo: false,
    dryRun: true,
    managers: ['apt', 'uv'],
    venvDir: '/tmp/' + 'v'.repeat(400),
    summary: { total: 40, alreadyInstalled: 0, installed: 0, wouldInstall: 40, failed: 0, manualRequired: 0 },
    results: Array.from({ length: 40 }, (_, i) => ({
      id: `tool-${i}`,
      category: 'core',
      installed: false,
      action: 'install',
      status: 'would-install',
      ok: true,
      manager: 'apt',
      command: `apt-get install -y tool-${i} ` + 'x'.repeat(300),
      note: 'n'.repeat(300),
    })),
  };
  const formatted = installTools.formatCompactJsonOutput(hugeReport, installTools.MAX_STDOUT_JSON_BYTES);
  const bytes = Buffer.byteLength(`${formatted}\n`, 'utf8');
  assert.ok(bytes <= 8192, `formatCompactJsonOutput exceeded 8192 bytes (${bytes})`);
  const parsedHuge = JSON.parse(formatted);
  assert.equal(parsedHuge.truncated, true);
  assert.equal(parsedHuge.summary.total, 40);
});

test('validateSafeSpawnSpec & filterWindowsPathext reject .ps1 shims, metacharacters, control chars, and unresolvable .cmd shims', () => {
  const tmp = makeTempDir('mu-install-shims-');
  try {
    // .ps1 rejection
    assert.equal(installTools.validateSafeSpawnSpec('C:\\tools\\uv.ps1', ['--version']).ok, false);
    assert.equal(installTools.validateSafeSpawnSpec('C:\\tools\\uv.PS1 ', ['--version']).ok, false);
    assert.deepStrictEqual(
      installTools.filterWindowsPathext('.PS1;.VBS;.EXE;.CMD;.JS'),
      ['.exe', '.cmd']
    );

    // Control characters & unsafe metacharacters
    assert.equal(installTools.validateSafeSpawnSpec('/usr/bin/brew\nid', ['install', 'jq']).ok, false);
    assert.equal(installTools.validateSafeSpawnSpec('/usr/bin/brew', ['install', 'jq\0evil']).ok, false);
    assert.equal(installTools.validateSafeSpawnSpec('C:\\tools\\brew%TEMP%.exe', ['install']).ok, false);

    // Valid synthetic .cmd shim resolves safely to process.execPath with shell: false
    const shimDir = path.join(tmp, 'shims');
    const pkgDir = path.join(shimDir, 'node_modules', 'tool', 'bin');
    fs.mkdirSync(pkgDir, { recursive: true });
    const entryJs = path.join(pkgDir, 'cli.js');
    fs.writeFileSync(entryJs, 'console.log("ok");\n', 'utf8');

    const goodShim = path.join(shimDir, 'tool.cmd');
    fs.writeFileSync(
      goodShim,
      '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\tool\\bin\\cli.js" %*\r\n',
      'utf8'
    );
    const okSpec = installTools.validateSafeSpawnSpec(goodShim, ['install', 'jq']);
    assert.equal(okSpec.ok, true);
    assert.equal(okSpec.shell, false);
    assert.equal(okSpec.resolvedFromShim, true);
    assert.equal(okSpec.binary, process.execPath);
    assert.equal(okSpec.args[0], fs.realpathSync(entryJs));
    assert.deepStrictEqual(okSpec.args.slice(1), ['install', 'jq']);

    // Metacharacters / trailing dot / opaque / traversal .cmd shims fail closed
    assert.equal(installTools.validateSafeSpawnSpec(`${goodShim}.`, ['install']).ok, false);
    assert.equal(installTools.validateSafeSpawnSpec(goodShim, ['install&calc']).ok, false);

    const opaqueShim = path.join(shimDir, 'opaque.cmd');
    fs.writeFileSync(opaqueShim, '@ECHO off\r\ncalc.exe %*\r\n', 'utf8');
    assert.equal(installTools.validateSafeSpawnSpec(opaqueShim, ['install']).ok, false);

    const outsideJs = path.join(tmp, 'escape.js');
    fs.writeFileSync(outsideJs, 'console.log("nope");\n', 'utf8');
    const traversalShim = path.join(shimDir, 'escape.cmd');
    fs.writeFileSync(traversalShim, '@ECHO off\r\nnode "%dp0%\\..\\escape.js" %*\r\n', 'utf8');
    assert.equal(installTools.validateSafeSpawnSpec(traversalShim, []).ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Unknown --category, unknown --tools, and unknown CLI flags fail closed
// ---------------------------------------------------------------------------

test('fail-closed CLI validation: unknown --category, unknown --tools, unknown flags, and invalid --platform exit non-zero', () => {
  assert.throws(() => installTools.parseCliArgs(['--unknown-flag']), /Unknown option/);
  assert.throws(() => installTools.parseCliArgs(['--category']), /Missing value for --category/);
  assert.throws(() => installTools.parseCliArgs(['--tools']), /Missing value for --tools/);
  assert.throws(() => installTools.parseCliArgs(['--platform']), /Missing value for --platform/);
  assert.throws(() => installTools.selectTargetTools({ categories: ['bogus'] }), /Unknown category/);
  assert.throws(() => installTools.selectTargetTools({ categories: ['all', 'bogus'] }), /Unknown category/);
  assert.throws(
    () => installTools.selectTargetTools({ tools: ['duckdb'], categories: ['bogus'] }),
    /Unknown category/
  );
  assert.throws(() => installTools.selectTargetTools({ tools: ['not-a-tool'] }), /Unknown tool ID/);
  assert.throws(() => installTools.normalizePlatform('solaris'), /Unsupported platform/);

  const tmp = makeTempDir('mu-install-failclosed-');
  try {
    const env = makeIsolatedCliEnv(tmp);
    const beforeTree = listFilesRecursive(tmp);

    const invalidCases = [
      { args: ['--category', 'bogus'], stderrRe: /Unknown category/ },
      { args: ['--category=core,nonexistent'], stderrRe: /Unknown category/ },
      { args: ['--category', 'all,bogus'], stderrRe: /Unknown category/ },
      { args: ['--tools', 'duckdb', '--category', 'bogus'], stderrRe: /Unknown category/ },
      { args: ['--tools', 'bogus-tool'], stderrRe: /Unknown tool ID/ },
      { args: ['--tools=duckdb,evil'], stderrRe: /Unknown tool ID/ },
      { args: ['--definitely-unknown-flag'], stderrRe: /Unknown option/ },
      { args: ['--shell'], stderrRe: /Unknown option/ },
      { args: ['positional'], stderrRe: /Unknown option/ },
      { args: ['--platform', 'freebsd'], stderrRe: /Unsupported platform/ },
      { args: ['--category', '--json'], stderrRe: /Missing value for --category/ },
      { args: ['--tools', '--dry-run'], stderrRe: /Missing value for --tools/ },
    ];

    for (const c of invalidCases) {
      const res = spawnSync(process.execPath, [INSTALL_TOOLS_SCRIPT, ...c.args], {
        cwd: ROOT,
        env,
        encoding: 'utf8',
        shell: false,
      });
      assert.notEqual(
        res.status,
        0,
        `expected non-zero exit code for ${c.args.join(' ')}, got ${res.status}`
      );
      assert.match(res.stderr, c.stderrRe);
    }

    assert.deepStrictEqual(
      listFilesRecursive(tmp),
      beforeTree,
      'invalid CLI invocations MUST NOT mutate disk'
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Option A: crew-graph SHA-256 release download, cargo fallback & CrewFlashMob deferral
// ---------------------------------------------------------------------------

function buildMinimalTarGz(filename, payloadBuf) {
  const header = Buffer.alloc(512, 0);
  header.write(filename, 0, 100, 'utf8');
  header.write('0000755\0', 100, 8, 'utf8');
  header.write('0000000\0', 108, 8, 'utf8');
  header.write('0000000\0', 116, 8, 'utf8');
  header.write(`${payloadBuf.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'utf8');
  header.write('00000000000\0', 136, 12, 'utf8');
  header.fill(0x20, 148, 156);
  header.write('0', 156, 1, 'utf8');
  header.write('ustar\0', 257, 6, 'utf8');
  header.write('00', 263, 2, 'utf8');
  let chksum = 0;
  for (let i = 0; i < 512; i += 1) chksum += header[i];
  header.write(`${chksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'utf8');

  const padLen = (512 - (payloadBuf.length % 512)) % 512;
  const tar = Buffer.concat([header, payloadBuf, Buffer.alloc(padLen, 0), Buffer.alloc(1024, 0)]);
  return zlib.gzipSync(tar);
}

function buildMinimalZip(filename, payloadBuf) {
  const nameBuf = Buffer.from(filename, 'utf8');
  const compBuf = zlib.deflateRawSync(payloadBuf);
  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt16LE(0, 6);
  lfh.writeUInt16LE(8, 8); // deflate
  lfh.writeUInt32LE(compBuf.length, 18);
  lfh.writeUInt32LE(payloadBuf.length, 22);
  lfh.writeUInt16LE(nameBuf.length, 26);
  lfh.writeUInt16LE(0, 28);

  const cdOffset = lfh.length + nameBuf.length + compBuf.length;
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(8, 10);
  cd.writeUInt32LE(compBuf.length, 20);
  cd.writeUInt32LE(payloadBuf.length, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt32LE(0, 42);

  const cdSize = cd.length + nameBuf.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([lfh, nameBuf, compBuf, cd, nameBuf, eocd]);
}

test('Option A crew-graph: solo SHA-256 release download + cargo fallback & CrewFlashMob ownership deferral', async () => {
  const tmp = makeTempDir('mu-install-crew-graph-');
  try {
    // 1. Solo mode prefers SHA-256-verified github-release and falls back to cargo when release fails
    const soloEnv = makeIsolatedCliEnv(tmp);
    const soloPlan = installTools.buildInstallPlan({
      platform: 'darwin',
      arch: 'arm64',
      tools: ['crew-graph'],
      env: soloEnv,
      includeDefaultDirs: false,
      skipDetectInstalled: true,
      managers: {
        'github-release': process.execPath,
        cargo: '/usr/local/bin/cargo',
      },
    });
    assert.equal(soloPlan.graphOwner, 'measureup');
    const cgItem = soloPlan.items[0];
    assert.equal(cgItem.id, 'crew-graph');
    assert.equal(cgItem.action, 'install');
    assert.equal(cgItem.manager, 'github-release');
    assert.match(cgItem.command, /openasocket\/crew-graph\/releases\/latest\/download\/crew-graph-aarch64-apple-darwin\.tar\.gz/);
    assert.ok(cgItem.fallback && cgItem.fallback.manager === 'cargo');

    // Simulate release fetch failing -> automatic cargo fallback with shell:false
    const fallbackCalls = [];
    const fbReport = installTools.executeInstallPlan(soloPlan, {
      dryRun: false,
      env: soloEnv,
      spawnFn: (bin, args, spawnOpts) => {
        fallbackCalls.push({ bin, args, shell: spawnOpts.shell });
        if (fallbackCalls.length === 1) {
          return { status: 1, stdout: '', stderr: 'offline' };
        }
        return { status: 0, stdout: 'installed', stderr: '' };
      },
    });
    assert.equal(fbReport.summary.installed, 1);
    assert.equal(fallbackCalls.length, 2);
    assert.equal(fallbackCalls[0].shell, false);
    assert.equal(fallbackCalls[1].shell, false);
    assert.equal(fallbackCalls[1].bin, '/usr/local/bin/cargo');
    assert.deepStrictEqual(fallbackCalls[1].args, [
      'install',
      '--git',
      'https://github.com/openasocket/crew-graph.git',
      '--locked',
      'crew-graph',
    ]);

    // 2. Offline SHA-256 verification + tar.gz / zip extraction + fail-closed tamper rejection
    const fakeBin = Buffer.from('#!/bin/sh\necho crew-graph 0.1.0\n', 'utf8');
    const tarGz = buildMinimalTarGz('crew-graph', fakeBin);
    const tarSha = crypto.createHash('sha256').update(tarGz).digest('hex');
    const sumsText = `${tarSha}  crew-graph-aarch64-apple-darwin.tar.gz\n`;
    const destDir = path.join(tmp, 'local-bin');

    const okInstall = await installTools.installCrewGraphRelease({
      platform: 'darwin',
      arch: 'arm64',
      destDir,
      fetchFn: async (url) => (url.endsWith('SHA256SUMS.txt') ? Buffer.from(sumsText, 'utf8') : tarGz),
    });
    assert.equal(okInstall.ok, true);
    assert.equal(okInstall.sha256, tarSha);
    assert.deepStrictEqual(fs.readFileSync(path.join(destDir, 'crew-graph')), fakeBin);

    // Tampered archive MUST fail closed on SHA-256 mismatch
    const tamperedDir = path.join(tmp, 'tampered-bin');
    await assert.rejects(
      () =>
        installTools.installCrewGraphRelease({
          platform: 'darwin',
          arch: 'arm64',
          destDir: tamperedDir,
          fetchFn: async (url) =>
            url.endsWith('SHA256SUMS.txt')
              ? Buffer.from(sumsText, 'utf8')
              : Buffer.concat([tarGz, Buffer.from('x')]),
        }),
      /SHA-256 verification failed/
    );
    assert.equal(fs.existsSync(path.join(tamperedDir, 'crew-graph')), false);

    // Windows ZIP extraction + SHA-256 verification
    const fakeExe = Buffer.from('MZ-fake-crew-graph-exe', 'utf8');
    const zipBuf = buildMinimalZip('crew-graph.exe', fakeExe);
    const zipSha = crypto.createHash('sha256').update(zipBuf).digest('hex');
    const winDest = path.join(tmp, 'win-bin');
    const winInstall = await installTools.installCrewGraphRelease({
      platform: 'win32',
      arch: 'x64',
      destDir: winDest,
      fetchFn: async (url) =>
        url.endsWith('SHA256SUMS.txt')
          ? Buffer.from(`${zipSha}  crew-graph-x86_64-pc-windows-msvc.zip\n`, 'utf8')
          : zipBuf,
    });
    assert.equal(winInstall.ok, true);
    assert.deepStrictEqual(fs.readFileSync(path.join(winDest, 'crew-graph.exe')), fakeExe);

    // 3. CrewFlashMob ownership deferral when $CREW_CONFIG_DIR/graph-owner.json declares owner="crew-flashmob"
    const ownedEnv = makeIsolatedCliEnv(tmp);
    fs.mkdirSync(ownedEnv.CREW_CONFIG_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(ownedEnv.CREW_CONFIG_DIR, 'graph-owner.json'),
      JSON.stringify({ schemaVersion: 1, owner: 'crew-flashmob', version: '0.5.0' }) + '\n',
      'utf8'
    );

    const deferredPlan = installTools.buildInstallPlan({
      platform: 'darwin',
      arch: 'arm64',
      categories: ['graph'],
      env: ownedEnv,
      includeDefaultDirs: false,
      skipDetectInstalled: true,
      managers: { 'github-release': process.execPath, cargo: '/usr/local/bin/cargo' },
    });
    assert.equal(deferredPlan.graphOwner, 'crew-flashmob');
    assert.equal(deferredPlan.managedByOwner, 1);
    assert.equal(deferredPlan.items[0].action, 'managed-by-owner');
    assert.equal(deferredPlan.items[0].managedBy, 'crew-flashmob');

    let deferredSpawns = 0;
    const deferredReport = installTools.executeInstallPlan(deferredPlan, {
      dryRun: false,
      env: ownedEnv,
      spawnFn: () => {
        deferredSpawns += 1;
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(deferredSpawns, 0, 'CrewFlashMob-owned graph tooling must not spawn installer when not explicitly requested');
    assert.equal(deferredReport.summary.managedByOwner, 1);
    assert.equal(deferredReport.summary.failed, 0);
    assert.equal(deferredReport.results[0].status, 'managed-by-owner');
    assert.equal(deferredReport.results[0].ok, true);
    assert.equal(deferredReport.results[0].managedBy, 'crew-flashmob');

    // Explicit --tools crew-graph still works even if graph-owner.json is present
    const explicitPlan = installTools.buildInstallPlan({
      platform: 'darwin',
      arch: 'arm64',
      tools: ['crew-graph'],
      env: ownedEnv,
      includeDefaultDirs: false,
      skipDetectInstalled: true,
      managers: { cargo: '/usr/local/bin/cargo' },
    });
    assert.equal(explicitPlan.items[0].action, 'install');
    assert.equal(explicitPlan.items[0].manager, 'cargo');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. CrewFlashMob 1a63a3d parity: MIN_CREW_GRAPH_VERSION, --upgrade & --enclave
// ---------------------------------------------------------------------------

test('crew-graph offline MIN_CREW_GRAPH_VERSION=0.4.0 check, --upgrade (cargo --force / flashmob hint) & --enclave hard-block', async () => {
  assert.equal(installTools.MIN_CREW_GRAPH_VERSION, '0.4.0');
  assert.equal(installTools.TOOL_CATALOG['crew-graph'].minVersion, '0.4.0');
  assert.equal(installTools.parseCrewGraphVersion('crew-graph 0.3.2\n'), '0.3.2');
  assert.equal(installTools.parseCrewGraphVersion('crew-graph v0.4.0 (abc123)\n'), '0.4.0');
  assert.equal(installTools.compareSemver('0.3.9', '0.4.0'), -1);
  assert.equal(installTools.compareSemver('0.4.0', '0.4.0'), 0);
  assert.equal(installTools.compareSemver('0.4.1', '0.4.0'), 1);

  const parsedFlags = installTools.parseCliArgs(['--upgrade', '--enclave', '--check', '--json']);
  assert.equal(parsedFlags.upgrade, true);
  assert.equal(parsedFlags.enclave, true);
  assert.equal(parsedFlags.checkOnly, true);
  assert.equal(parsedFlags.json, true);

  const tmp = makeTempDir('mu-install-version-enclave-');
  try {
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const fakeBin = path.join(binDir, process.platform === 'win32' ? 'crew-graph.cmd' : 'crew-graph');
    fs.writeFileSync(
      fakeBin,
      process.platform === 'win32'
        ? '@ECHO off\r\necho crew-graph 0.3.2\r\n'
        : '#!/bin/sh\necho "crew-graph 0.3.2"\n',
      { encoding: 'utf8', mode: 0o755 }
    );
    if (process.platform !== 'win32') fs.chmodSync(fakeBin, 0o755);

    const soloEnv = makeIsolatedCliEnv(tmp, { PATH: binDir });

    // 1. Offline version probe flags v0.3.2 as outdated (< 0.4.0) with upgrade hint
    const outdatedPlan = installTools.buildInstallPlan({
      platform: 'darwin',
      arch: 'arm64',
      tools: ['crew-graph'],
      env: soloEnv,
      includeDefaultDirs: false,
      managers: { cargo: '/usr/local/bin/cargo' },
      versionSpawnFn: () => ({ status: 0, stdout: 'crew-graph 0.3.2\n', stderr: '' }),
    });
    assert.equal(outdatedPlan.outdated, 1);
    const outdatedItem = outdatedPlan.items[0];
    assert.equal(outdatedItem.installed, true);
    assert.equal(outdatedItem.installedVersion, '0.3.2');
    assert.equal(outdatedItem.minVersion, '0.4.0');
    assert.equal(outdatedItem.outdated, true);
    assert.equal(outdatedItem.action, 'already-installed');
    assert.match(outdatedItem.note, /--upgrade/);
    assert.match(outdatedItem.note, /crew-flashmob graph upgrade/);

    // 2. Current v0.4.0 is NOT outdated
    const currentPlan = installTools.buildInstallPlan({
      platform: 'darwin',
      arch: 'arm64',
      tools: ['crew-graph'],
      env: soloEnv,
      includeDefaultDirs: false,
      managers: { cargo: '/usr/local/bin/cargo' },
      versionSpawnFn: () => ({ status: 0, stdout: 'crew-graph 0.4.0\n', stderr: '' }),
    });
    assert.equal(currentPlan.outdated, 0);
    assert.equal(currentPlan.items[0].installedVersion, '0.4.0');
    assert.equal(currentPlan.items[0].outdated, false);

    // 3. --upgrade plans cargo --force upgrade (would-upgrade in dry-run)
    const upgradePlan = installTools.buildInstallPlan({
      platform: 'darwin',
      arch: 'arm64',
      tools: ['crew-graph'],
      upgrade: true,
      env: soloEnv,
      includeDefaultDirs: false,
      managers: { cargo: '/usr/local/bin/cargo' },
      versionSpawnFn: () => ({ status: 0, stdout: 'crew-graph 0.3.2\n', stderr: '' }),
    });
    assert.equal(upgradePlan.toUpgrade, 1);
    assert.equal(upgradePlan.items[0].action, 'upgrade');
    assert.ok(upgradePlan.items[0].args.includes('--force'));
    const upgradeDry = installTools.executeInstallPlan(upgradePlan, { dryRun: true, env: soloEnv });
    assert.equal(upgradeDry.results[0].status, 'would-upgrade');
    assert.equal(upgradeDry.summary.wouldUpgrade, 1);

    // 4. --enclave / CREW_ENCLAVE=1 hard-blocks remote install/upgrade & release download
    const enclavePlan = installTools.buildInstallPlan({
      platform: 'darwin',
      arch: 'arm64',
      tools: ['crew-graph'],
      upgrade: true,
      enclave: true,
      env: soloEnv,
      includeDefaultDirs: false,
      managers: { 'github-release': process.execPath, cargo: '/usr/local/bin/cargo' },
      versionSpawnFn: () => ({ status: 0, stdout: 'crew-graph 0.3.2\n', stderr: '' }),
    });
    assert.equal(enclavePlan.enclave, true);
    assert.equal(enclavePlan.blockedEnclave, 1);
    assert.equal(enclavePlan.items[0].action, 'blocked-enclave');
    let enclaveSpawns = 0;
    const enclaveReport = installTools.executeInstallPlan(enclavePlan, {
      dryRun: false,
      env: soloEnv,
      spawnFn: () => {
        enclaveSpawns += 1;
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(enclaveSpawns, 0, '--enclave must never spawn installers');
    assert.equal(enclaveReport.results[0].status, 'blocked-enclave');
    assert.equal(enclaveReport.results[0].ok, false);
    assert.equal(enclaveReport.summary.blockedEnclave, 1);

    let fetchCalled = 0;
    await assert.rejects(
      () =>
        installTools.installCrewGraphRelease({
          platform: 'darwin',
          arch: 'arm64',
          env: { ...soloEnv, CREW_ENCLAVE: '1' },
          destDir: path.join(tmp, 'enclave-bin'),
          fetchFn: async () => {
            fetchCalled += 1;
            return Buffer.alloc(0);
          },
        }),
      /blocked by enclave posture/i
    );
    assert.equal(fetchCalled, 0, 'enclave posture must hard-block before any network call');

    // 5. FlashMob-owned outdated crew-graph recommends `crew-flashmob graph upgrade`
    const ownedEnv = makeIsolatedCliEnv(tmp, { PATH: binDir });
    fs.mkdirSync(ownedEnv.CREW_CONFIG_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(ownedEnv.CREW_CONFIG_DIR, 'graph-owner.json'),
      JSON.stringify({ schemaVersion: 1, owner: 'crew-flashmob', version: '0.5.0' }) + '\n',
      'utf8'
    );
    const ownedOutdated = installTools.buildInstallPlan({
      platform: 'darwin',
      arch: 'arm64',
      categories: ['graph'],
      env: ownedEnv,
      includeDefaultDirs: false,
      managers: { cargo: '/usr/local/bin/cargo' },
      versionSpawnFn: () => ({ status: 0, stdout: 'crew-graph 0.3.2\n', stderr: '' }),
    });
    assert.equal(ownedOutdated.items[0].outdated, true);
    assert.equal(ownedOutdated.items[0].command, 'crew-flashmob graph upgrade');
    assert.match(ownedOutdated.items[0].note, /crew-flashmob graph upgrade/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
