'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
  fs.mkdirSync(home, { recursive: true });
  const env = {
    HOME: home,
    USERPROFILE: home,
    XDG_DATA_HOME: xdgData,
    LOCALAPPDATA: localAppData,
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
        expectedCount: 5,
      },
      {
        args: ['--list', '--json', '--platform', 'darwin'],
        env: basePosixEnv,
        expectedMode: 'check',
        expectedPlatform: 'darwin',
        expectedNoSudo: false,
        expectedCount: 5,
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
        args: ['--check', '--json', '--platform', 'linux'],
        env: basePosixEnv,
        expectedMode: 'check',
        expectedPlatform: 'linux',
        expectedNoSudo: false,
        expectedCount: 5,
      },
      {
        args: ['--list', '--json', '--platform', 'linux', '--no-sudo'],
        env: basePosixEnv,
        expectedMode: 'check',
        expectedPlatform: 'linux',
        expectedNoSudo: true,
        expectedCount: 5,
      },
      {
        args: ['--dry-run', '--json', '--platform', 'linux', '--no-sudo', '--category', 'all'],
        env: basePosixEnv,
        expectedMode: 'dry-run',
        expectedPlatform: 'linux',
        expectedNoSudo: true,
        expectedCount: 5,
      },
      {
        args: ['--check', '--json', '--platform', 'win32'],
        env: baseWinEnv,
        expectedMode: 'check',
        expectedPlatform: 'win32',
        expectedNoSudo: false,
        expectedCount: 5,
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
      },
    });
    const duckdbNoSudo = linuxNoSudo.items.find((i) => i.id === 'duckdb');
    const jqNoSudo = linuxNoSudo.items.find((i) => i.id === 'jq');
    const scipyNoSudo = linuxNoSudo.items.find((i) => i.id === 'scipy');
    assert.equal(duckdbNoSudo.action, 'manual-required');
    assert.equal(duckdbNoSudo.binary, null);
    assert.match(duckdbNoSudo.note, /--no-sudo/);
    assert.equal(jqNoSudo.action, 'manual-required');
    assert.equal(scipyNoSudo.action, 'install');
    assert.equal(scipyNoSudo.manager, 'uv');
    assert.equal(scipyNoSudo.requiresVenv, true);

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
    assert.equal(dryReport.summary.wouldInstall, 5);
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
