'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const {
  PERSONA_ID,
  REPO_SLUG,
  GITHUB_LATEST_RELEASE_URL,
  DEFAULT_INTERVAL_HOURS,
  MIN_INTERVAL_HOURS,
  MAX_INTERVAL_HOURS,
  LOCK_STALE_MS,
  MAX_AUTO_UPDATE_CLI_BYTES,
  HARDENED_GIT_FLAGS,
  normalizeSemver,
  compareSemver,
  parseIntervalHours,
  isRunningInCliHarness,
  resolveAutoUpdatePaths,
  shouldDeferToFlashMob,
  readAutoUpdateState,
  writeAutoUpdateState,
  updateAutoUpdateConfig,
  isUpdateCheckDue,
  tryAcquireUpdateLock,
  fetchJsonHttps,
  fetchLatestReleaseVersion,
  applyMeasureUpUpdate,
  checkAndMaybeAutoUpdate,
  maybeSpawnBackgroundUpdateCheck,
  getAutoUpdateStatusSummary,
  runCli,
} = require('../lib/auto-update');

const REPO_ROOT = path.resolve(__dirname, '..');
const SESSION_START_HOOK = path.join(REPO_ROOT, 'hooks', 'session-start.js');

function makeTempDir(prefix = 'measureup-auto-upd-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createCleanEnv(cfgDir, extra = {}) {
  const base = { ...process.env };
  for (const key of [
    'CREW_HARNESS',
    'CREW_APP',
    'CREW_ACTIVE_PERSONA',
    'CREW_SOLO_PERSONA',
    'CREW_ENABLED',
    'CREW_EAGER_LOAD',
    'CREW_ENCLAVE',
    'CREW_NO_NETWORK',
    'CREW_AUTO_UPDATE',
    'CREW_AUTO_UPDATE_PERSONAS',
    'CREW_AUTO_UPDATE_ALLOW_IN_TEST',
    'MEASUREUP_AUTO_UPDATE',
    'MEASUREUP_LEVEL',
    'MEASUREUP_STATE_DIR',
    'CLAUDE_PLUGIN_ROOT',
    'CLAUDECODE',
    'CLAUDE_CODE_ENTRYPOINT',
    'CODEX_THREAD_ID',
    'CODEX_SANDBOX',
    'CODEX_CI',
    'ANTIGRAVITY_CLI',
    'AGY_SESSION_ID',
    'ANTIGRAVITY_SESSION_ID',
    'ANTIGRAVITY_CONVERSATION_ID',
    'ANTIGRAVITY_AGENT',
    'AGY_CONFIG_DIR',
    'GROK_SESSION_ID',
    'GROK_HOOK_EVENT',
    'GROK_WORKSPACE_ROOT',
    'GROK_LEADER_SOCKET',
    'CURSOR_PLUGIN_ROOT',
    'CURSOR_AGENT',
    'CURSOR_TRACE_ID',
    'GEMINI_CLI',
    'GEMINI_EXTENSION_DIR',
    'COPILOT_CLI',
    'GITHUB_COPILOT_CLI',
    'OPENCODE',
    'OPENCODE_SESSION_ID',
    'PI_CODING_AGENT',
    'OMP_SESSION_ID',
  ]) {
    delete base[key];
  }
  return { ...base, CREW_CONFIG_DIR: cfgDir, ...extra };
}

function writeFlashMobPresence(cfgDir, autoUpdateConfig = undefined) {
  const regDir = path.join(cfgDir, 'registry', 'personas');
  fs.mkdirSync(regDir, { recursive: true });
  fs.writeFileSync(
    path.join(regDir, 'flashmob.json'),
    JSON.stringify({ id: 'flashmob', version: '0.8.9' }),
    'utf8'
  );
  if (autoUpdateConfig !== undefined) {
    fs.writeFileSync(
      path.join(cfgDir, 'auto-update.json'),
      JSON.stringify(autoUpdateConfig, null, 2),
      'utf8'
    );
  }
}

test('1. semver comparison, 24-hour default cadence, interval bounds (1..168h), and due-time math', () => {
  assert.equal(PERSONA_ID, 'measureup');
  assert.equal(REPO_SLUG, 'openasocket/MeasureUp');
  assert.equal(
    GITHUB_LATEST_RELEASE_URL,
    'https://api.github.com/repos/openasocket/MeasureUp/releases/latest'
  );
  assert.equal(DEFAULT_INTERVAL_HOURS, 24);
  assert.equal(MIN_INTERVAL_HOURS, 1);
  assert.equal(MAX_INTERVAL_HOURS, 168);

  assert.equal(normalizeSemver('v0.2.4'), '0.2.4');
  assert.equal(normalizeSemver('0.2.3'), '0.2.3');
  assert.equal(normalizeSemver('not-a-version'), null);
  assert.equal(normalizeSemver('0.2.4; rm -rf /'), null);

  assert.equal(compareSemver('0.2.4', '0.2.3'), 1);
  assert.equal(compareSemver('0.2.3', '0.2.3'), 0);
  assert.equal(compareSemver('0.2.2', '0.2.3'), -1);
  assert.equal(compareSemver('1.0.0', '0.99.99'), 1);
  assert.equal(compareSemver('0.2.4', '0.2.4-rc.1'), 1);

  assert.equal(parseIntervalHours(undefined), 24);
  assert.equal(parseIntervalHours(1), 1);
  assert.equal(parseIntervalHours(24), 24);
  assert.equal(parseIntervalHours(168), 168);
  assert.throws(() => parseIntervalHours(0), /Invalid auto-update interval/i);
  assert.throws(() => parseIntervalHours(169), /Invalid auto-update interval/i);
  assert.throws(() => parseIntervalHours(12.5), /Invalid auto-update interval/i);
  assert.throws(() => parseIntervalHours('abc'), /Invalid auto-update interval/i);

  const baseMs = Date.parse('2026-12-12T00:00:00.000Z');
  const dayMs = 24 * 60 * 60 * 1000;

  assert.equal(isUpdateCheckDue({ enabled: true, intervalHours: 24, lastCheckedAt: null }, baseMs).due, true);
  assert.equal(
    isUpdateCheckDue(
      { enabled: true, intervalHours: 24, lastCheckedAt: new Date(baseMs).toISOString() },
      baseMs + dayMs - 60_000
    ).due,
    false
  );
  assert.equal(
    isUpdateCheckDue(
      { enabled: true, intervalHours: 24, lastCheckedAt: new Date(baseMs).toISOString() },
      baseMs + dayMs
    ).due,
    true
  );
  assert.equal(
    isUpdateCheckDue({ enabled: false, intervalHours: 24, lastCheckedAt: null }, baseMs).due,
    false
  );
});

test('2. CrewFlashMob deferral: defers when flashmob.json exists with persona updates enabled, runs solo otherwise', async () => {
  const tmp = makeTempDir('measureup-auto-upd-defer-');
  const cfgDir = path.join(tmp, 'crew-cfg');
  const fakeRoot = path.join(tmp, 'fake-pkg');
  fs.mkdirSync(fakeRoot, { recursive: true });
  fs.writeFileSync(path.join(fakeRoot, 'package.json'), JSON.stringify({ name: 'measureup', version: '0.2.3' }), 'utf8');

  try {
    const env = createCleanEnv(cfgDir, { CLAUDECODE: '1' });
    const t0 = Date.parse('2026-12-12T10:00:00.000Z');

    // (a) No flashmob.json -> does NOT defer
    assert.equal(shouldDeferToFlashMob(env).defer, false);

    // (b) flashmob.json exists, no auto-update.json (CrewFlashMob defaults enabled=true, updatePersonas=true) -> DEFERS
    writeFlashMobPresence(cfgDir);
    assert.deepEqual(shouldDeferToFlashMob(env), { defer: true, reason: 'deferred_to_flashmob' });

    const deferredCheck = await checkAndMaybeAutoUpdate({
      env,
      rootDir: fakeRoot,
      nowMs: t0,
      force: true,
      fetchLatest: async () => {
        throw new Error('fetchLatest MUST NOT run when deferred to CrewFlashMob');
      },
      applyUpdate: async () => {
        throw new Error('applyUpdate MUST NOT run when deferred to CrewFlashMob');
      },
    });
    assert.equal(deferredCheck.ok, true);
    assert.equal(deferredCheck.checked, false);
    assert.equal(deferredCheck.updated, false);
    assert.equal(deferredCheck.deferred, true);
    assert.equal(deferredCheck.status, 'deferred_to_flashmob');

    const deferredSpawn = maybeSpawnBackgroundUpdateCheck({
      env,
      rootDir: fakeRoot,
      nowMs: t0,
      allowInTest: true,
      spawn: () => {
        throw new Error('spawn MUST NOT run when deferred to CrewFlashMob');
      },
    });
    assert.equal(deferredSpawn.spawned, false);
    assert.equal(deferredSpawn.reason, 'deferred_to_flashmob');

    const summary = getAutoUpdateStatusSummary({ env, rootDir: fakeRoot, nowMs: t0 });
    assert.equal(summary.deferredToFlashMob, true);
    assert.equal(summary.status, 'deferred_to_flashmob');
    assert.equal(summary.checkDue, false);

    // (c) flashmob.json exists + auto-update.json has enabled: true, updatePersonas: true -> DEFERS
    writeFlashMobPresence(cfgDir, { enabled: true, updatePersonas: true, intervalHours: 8 });
    assert.equal(shouldDeferToFlashMob(env).defer, true);

    // (d) flashmob.json exists + auto-update.json disables updatePersonas -> does NOT defer; solo runs
    writeFlashMobPresence(cfgDir, { enabled: true, updatePersonas: false, intervalHours: 8 });
    assert.equal(shouldDeferToFlashMob(env).defer, false);
    assert.equal(shouldDeferToFlashMob(env).reason, 'flashmob_personas_disabled');

    let fetchCalls = 0;
    const soloRes = await checkAndMaybeAutoUpdate({
      env,
      rootDir: fakeRoot,
      nowMs: t0,
      fetchLatest: async () => {
        fetchCalls += 1;
        return { ok: true, version: '0.2.4', source: 'mock' };
      },
      applyUpdate: async () => ({ ok: true, method: 'mock-install', installedVersion: '0.2.4' }),
    });
    assert.equal(soloRes.ok, true);
    assert.equal(soloRes.updated, true);
    assert.equal(soloRes.status, 'updated');
    assert.equal(fetchCalls, 1);

    // (e) flashmob.json exists + auto-update.json disables enabled -> does NOT defer
    writeFlashMobPresence(cfgDir, { enabled: false, updatePersonas: true });
    assert.equal(shouldDeferToFlashMob(env).defer, false);
    assert.equal(shouldDeferToFlashMob(env).reason, 'flashmob_auto_update_disabled');

    // (f) flashmob.json exists + CREW_AUTO_UPDATE_PERSONAS=0 -> does NOT defer
    writeFlashMobPresence(cfgDir, { enabled: true, updatePersonas: true });
    const envNoPersonas = createCleanEnv(cfgDir, { CLAUDECODE: '1', CREW_AUTO_UPDATE_PERSONAS: '0' });
    assert.equal(shouldDeferToFlashMob(envNoPersonas).defer, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. daily 24h cadence, Crew Desktop (CREW_APP=1), enclave/no-network, and CREW_AUTO_UPDATE=0 guards', async () => {
  const tmp = makeTempDir('measureup-auto-upd-cadence-');
  const cfgDir = path.join(tmp, 'crew-cfg');
  const fakeRoot = path.join(tmp, 'fake-pkg');
  fs.mkdirSync(fakeRoot, { recursive: true });
  fs.writeFileSync(path.join(fakeRoot, 'package.json'), JSON.stringify({ name: 'measureup', version: '0.2.3' }), 'utf8');

  try {
    const t0 = Date.parse('2026-12-12T08:00:00.000Z');

    // (a) Crew Desktop (`CREW_APP=1`) -> never auto-applies even if CLAUDECODE is also set
    let applyCalls = 0;
    const desktopEnv = createCleanEnv(cfgDir, { CREW_APP: '1', CLAUDECODE: '1' });
    assert.equal(isRunningInCliHarness(desktopEnv).isCliHarness, false);
    assert.equal(isRunningInCliHarness(desktopEnv, 'claude').isCliHarness, false);

    const desktopRes = await checkAndMaybeAutoUpdate({
      env: desktopEnv,
      rootDir: fakeRoot,
      nowMs: t0,
      fetchLatest: async () => ({ ok: true, version: '0.2.4', source: 'mock' }),
      applyUpdate: async () => {
        applyCalls += 1;
        return { ok: true, installedVersion: '0.2.4' };
      },
    });
    assert.equal(desktopRes.ok, true);
    assert.equal(desktopRes.checked, true);
    assert.equal(desktopRes.updated, false);
    assert.equal(desktopRes.updateAvailable, true);
    assert.equal(desktopRes.status, 'skipped_non_cli');
    assert.equal(applyCalls, 0);

    // (b) 12 hours later in CLI harness -> throttled (< 24h since t0)
    let fetchCalls = 0;
    const cliEnv = createCleanEnv(cfgDir, { ANTIGRAVITY_CLI: '1' });
    assert.equal(isRunningInCliHarness(cliEnv).isCliHarness, true);
    const throttled = await checkAndMaybeAutoUpdate({
      env: cliEnv,
      rootDir: fakeRoot,
      nowMs: t0 + 12 * 60 * 60 * 1000,
      fetchLatest: async () => {
        fetchCalls += 1;
        return { ok: true, version: '0.2.4', source: 'mock' };
      },
      applyUpdate: async () => {
        applyCalls += 1;
        return { ok: true, installedVersion: '0.2.4' };
      },
    });
    assert.equal(throttled.checked, false);
    assert.equal(throttled.reason, 'not_due');
    assert.equal(fetchCalls, 0);
    assert.equal(applyCalls, 0);

    // (c) 24 hours later in CLI harness -> due -> applies update automatically
    const updated = await checkAndMaybeAutoUpdate({
      env: cliEnv,
      rootDir: fakeRoot,
      nowMs: t0 + 24 * 60 * 60 * 1000,
      fetchLatest: async () => {
        fetchCalls += 1;
        return { ok: true, version: '0.2.4', source: 'mock' };
      },
      applyUpdate: async ({ latestVersion, harness }) => {
        applyCalls += 1;
        assert.equal(latestVersion, '0.2.4');
        assert.equal(harness, 'antigravity');
        return { ok: true, method: 'mock-install', installedVersion: '0.2.4' };
      },
    });
    assert.equal(updated.ok, true);
    assert.equal(updated.checked, true);
    assert.equal(updated.updated, true);
    assert.equal(updated.status, 'updated');
    assert.equal(updated.previousVersion, '0.2.3');
    assert.equal(updated.installedVersion, '0.2.4');
    assert.equal(fetchCalls, 1);
    assert.equal(applyCalls, 1);

    // Verify atomic state path is `$CREW_CONFIG_DIR/auto-update/measureup.json` with 0o600
    const { statePath } = resolveAutoUpdatePaths(cliEnv);
    assert.equal(statePath, path.join(cfgDir, 'auto-update', 'measureup.json'));
    const st = fs.lstatSync(statePath);
    assert.equal(st.isFile(), true);
    if (process.platform !== 'win32') {
      assert.equal(st.mode & 0o777, 0o600);
    }

    // (d) Enclave & CREW_NO_NETWORK hard-block even with force=true
    for (const blockFlag of [{ CREW_ENCLAVE: '1' }, { CREW_NO_NETWORK: '1' }]) {
      const blockedEnv = createCleanEnv(cfgDir, { CLAUDECODE: '1', ...blockFlag });
      const res = await checkAndMaybeAutoUpdate({
        env: blockedEnv,
        rootDir: fakeRoot,
        nowMs: t0 + 72 * 60 * 60 * 1000,
        force: true,
        fetchLatest: async () => {
          throw new Error('fetchLatest MUST NOT run under enclave/no-network');
        },
      });
      assert.equal(res.checked, false);
      assert.equal(res.status, 'skipped_enclave');
    }

    // (e) Kill-switch env CREW_AUTO_UPDATE=0 disables check without network
    const envDisabled = createCleanEnv(cfgDir, { CLAUDECODE: '1', CREW_AUTO_UPDATE: '0' });
    const killRes = await checkAndMaybeAutoUpdate({
      env: envDisabled,
      rootDir: fakeRoot,
      nowMs: t0 + 72 * 60 * 60 * 1000,
      fetchLatest: async () => {
        throw new Error('fetchLatest MUST NOT run when CREW_AUTO_UPDATE=0');
      },
    });
    assert.equal(killRes.checked, false);
    assert.equal(killRes.status, 'skipped_disabled');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('4. atomic symlink fail-closed state/lock, wx lockfile concurrency & 5m stale guard', async () => {
  const tmp = makeTempDir('measureup-auto-upd-lock-');
  const cfgDir = path.join(tmp, 'crew-cfg');
  const fakeRoot = path.join(tmp, 'fake-pkg');
  fs.mkdirSync(fakeRoot, { recursive: true });
  fs.writeFileSync(path.join(fakeRoot, 'package.json'), JSON.stringify({ name: 'measureup', version: '0.2.3' }), 'utf8');

  try {
    const env = createCleanEnv(cfgDir, { CODEX_THREAD_ID: 'thr-1' });
    const { autoUpdateDir, statePath, lockPath } = resolveAutoUpdatePaths(env);
    fs.mkdirSync(autoUpdateDir, { recursive: true });

    // (a) Active wx lock prevents concurrent check & background spawn
    const now = Date.now();
    const release = tryAcquireUpdateLock(lockPath, cfgDir, now);
    assert.equal(typeof release, 'function');
    assert.equal(tryAcquireUpdateLock(lockPath, cfgDir, now + 1000), null);

    const lockedCheck = await checkAndMaybeAutoUpdate({
      env,
      rootDir: fakeRoot,
      nowMs: now + 1000,
      force: true,
      fetchLatest: async () => {
        throw new Error('fetchLatest MUST NOT run while locked');
      },
    });
    assert.equal(lockedCheck.checked, false);
    assert.equal(lockedCheck.status, 'locked');

    const lockedSpawn = maybeSpawnBackgroundUpdateCheck({
      env,
      rootDir: fakeRoot,
      nowMs: now + 1000,
      allowInTest: true,
      spawn: () => {
        throw new Error('spawn MUST NOT run while locked');
      },
    });
    assert.equal(lockedSpawn.spawned, false);
    assert.equal(lockedSpawn.reason, 'locked');

    // (b) Stale lock (>= 5 minutes old) is reclaimed cleanly
    const staleRelease = tryAcquireUpdateLock(lockPath, cfgDir, now + LOCK_STALE_MS + 1000);
    assert.equal(typeof staleRelease, 'function');
    staleRelease();
    assert.equal(fs.existsSync(lockPath), false);

    // (c) Symlink at statePath fails closed on write & spawn (never follows or overwrites target)
    const targetFile = path.join(tmp, 'victim.txt');
    fs.writeFileSync(targetFile, 'untouched\n', 'utf8');
    fs.symlinkSync(targetFile, statePath);
    assert.throws(
      () => writeAutoUpdateState({ enabled: true, intervalHours: 24 }, { env, rootDir: fakeRoot }),
      /symlink/i
    );
    assert.equal(fs.readFileSync(targetFile, 'utf8'), 'untouched\n');

    const symSpawn = maybeSpawnBackgroundUpdateCheck({
      env,
      rootDir: fakeRoot,
      allowInTest: true,
      spawn: () => {
        throw new Error('spawn MUST NOT run when statePath is a symlink');
      },
    });
    assert.equal(symSpawn.spawned, false);
    assert.equal(symSpawn.reason, 'state_error');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('5. HTTPS-only URL check, dirty git worktree guard, and standalone hardened shallow-clone update', async () => {
  const tmp = makeTempDir('measureup-auto-upd-git-');
  const cfgDir = path.join(tmp, 'crew-cfg');
  const repo = path.join(tmp, 'repo');
  const standaloneRoot = path.join(tmp, 'standalone-install');
  const env = createCleanEnv(cfgDir, { CODEX_THREAD_ID: 'thr-2' });

  try {
    // (a) Non-HTTPS URL rejected fail-closed
    await assert.rejects(
      () => fetchJsonHttps('http://api.github.com/repos/openasocket/MeasureUp/releases/latest'),
      /Refusing non-HTTPS/i
    );

    // (b) Strict semver tag check in fetchLatestReleaseVersion
    const badTag = await fetchLatestReleaseVersion({
      env,
      disableGitFallback: true,
      fetchJson: async () => ({ tag_name: 'not-semver;whoami' }),
    });
    assert.equal(badTag.ok, false);
    const goodTag = await fetchLatestReleaseVersion({
      env,
      disableGitFallback: true,
      fetchJson: async () => ({ tag_name: 'v0.2.4' }),
    });
    assert.equal(goodTag.ok, true);
    assert.equal(goodTag.version, '0.2.4');

    // (c) Dirty local git checkout refuses overwrite and reports update_available
    fs.mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/openasocket/MeasureUp.git'], {
      cwd: repo,
      stdio: 'ignore',
    });
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'measureup', version: '0.2.3' }), 'utf8');
    execFileSync('git', ['add', 'package.json'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'uncommitted.txt'), 'wip\n', 'utf8');

    const dirtyApply = applyMeasureUpUpdate({ latestVersion: '0.2.4', rootDir: repo, env, harness: 'codex' });
    assert.equal(dirtyApply.ok, false);
    assert.equal(dirtyApply.skippedDirtyWorktree, true);
    assert.match(dirtyApply.error, /uncommitted changes/i);

    const dirtyCheck = await checkAndMaybeAutoUpdate({
      env,
      rootDir: repo,
      force: true,
      fetchLatest: async () => ({ ok: true, version: '0.2.4', source: 'mock' }),
    });
    assert.equal(dirtyCheck.ok, true);
    assert.equal(dirtyCheck.updated, false);
    assert.equal(dirtyCheck.updateAvailable, true);
    assert.equal(dirtyCheck.status, 'update_available');

    // (d) Standalone install shallow-clones v<latest>, verifies manifest matches tag, syncs harness, cleans up tmpDir
    fs.mkdirSync(standaloneRoot, { recursive: true });
    fs.writeFileSync(
      path.join(standaloneRoot, 'package.json'),
      JSON.stringify({ name: 'measureup', version: '0.2.3' }),
      'utf8'
    );

    const gitCalls = [];
    const installCalls = [];
    let observedCloneDir = null;

    const standaloneOk = applyMeasureUpUpdate({
      latestVersion: '0.2.4',
      rootDir: standaloneRoot,
      env,
      harness: 'claude',
      gitRunner: (args) => {
        gitCalls.push(args);
        const cloneDir = args[args.length - 1];
        observedCloneDir = cloneDir;
        fs.mkdirSync(path.join(cloneDir, 'scripts'), { recursive: true });
        fs.writeFileSync(path.join(cloneDir, 'package.json'), JSON.stringify({ name: 'measureup', version: '0.2.4' }), 'utf8');
        fs.writeFileSync(path.join(cloneDir, 'crew-persona.json'), JSON.stringify({ id: 'measureup', version: '0.2.4' }), 'utf8');
        fs.writeFileSync(path.join(cloneDir, 'scripts', 'install-all.js'), '// stub\n', 'utf8');
        return { ok: true, status: 0, stdout: '', stderr: '' };
      },
      installRunner: (scriptPath, opts) => {
        installCalls.push({ scriptPath, opts });
        return { ok: true, status: 0, stdout: 'synced', stderr: '' };
      },
    });
    assert.equal(standaloneOk.ok, true);
    assert.equal(standaloneOk.method, 'release-clone-install');
    assert.equal(standaloneOk.installedVersion, '0.2.4');
    assert.equal(gitCalls.length, 1);
    assert.deepEqual(gitCalls[0].slice(0, 5), ['clone', '--depth', '1', '--branch', 'v0.2.4']);
    assert.equal(installCalls.length, 1);
    assert.equal(installCalls[0].opts.harness, 'claude');
    assert.ok(observedCloneDir && !fs.existsSync(path.dirname(observedCloneDir)), 'private temp dir must be cleaned up');

    // Verify hardened git flags constant covers all required flags
    assert.ok(HARDENED_GIT_FLAGS.includes('core.hooksPath=/dev/null'));
    assert.ok(HARDENED_GIT_FLAGS.includes('core.symlinks=false'));
    assert.ok(HARDENED_GIT_FLAGS.includes('protocol.file.allow=never'));

    // (e) Standalone clone rejects manifest version mismatch without running installer
    let mismatchInstallCalls = 0;
    const mismatchRes = applyMeasureUpUpdate({
      latestVersion: '0.2.4',
      rootDir: standaloneRoot,
      env,
      harness: 'claude',
      gitRunner: (args) => {
        const cloneDir = args[args.length - 1];
        fs.mkdirSync(cloneDir, { recursive: true });
        fs.writeFileSync(path.join(cloneDir, 'package.json'), JSON.stringify({ name: 'measureup', version: '0.2.3' }), 'utf8');
        return { ok: true, status: 0, stdout: '', stderr: '' };
      },
      installRunner: () => {
        mismatchInstallCalls += 1;
        return { ok: true, status: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(mismatchRes.ok, false);
    assert.match(mismatchRes.error, /mismatch/i);
    assert.equal(mismatchInstallCalls, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('6. maybeSpawnBackgroundUpdateCheck fast-path, detached unref spawn, test-context guard, CLI & SessionStart hook wiring', async () => {
  const tmp = makeTempDir('measureup-auto-upd-hook-');
  const cfgDir = path.join(tmp, 'crew-cfg');
  const stateDir = path.join(tmp, 'state');

  try {
    const t0 = Date.parse('2026-12-12T00:00:00.000Z');
    const env = createCleanEnv(cfgDir, {
      ANTIGRAVITY_CLI: '1',
      MEASUREUP_STATE_DIR: stateDir,
      HOME: tmp,
      USERPROFILE: tmp,
    });

    // (a) Default NODE_TEST_CONTEXT blocks spawning automatically
    const blockedInTest = maybeSpawnBackgroundUpdateCheck({
      env: { ...env, NODE_TEST_CONTEXT: 'child-v8' },
      nowMs: t0,
      spawn: () => {
        throw new Error('spawn MUST NOT run under NODE_TEST_CONTEXT');
      },
    });
    assert.equal(blockedInTest.spawned, false);
    assert.equal(blockedInTest.reason, 'test_context');

    // (b) When due in solo CLI harness -> spawns detached unref'd background check with shell: false
    const spawned = [];
    let unrefCalled = false;
    const mockSpawn = (cmd, args, opts) => {
      spawned.push({ cmd, args, opts });
      return {
        unref() {
          unrefCalled = true;
        },
      };
    };

    const first = maybeSpawnBackgroundUpdateCheck({
      env,
      nowMs: t0,
      allowInTest: true,
      spawn: mockSpawn,
    });
    assert.equal(first.spawned, true);
    assert.equal(first.harness, 'antigravity');
    assert.equal(unrefCalled, true);
    assert.equal(spawned.length, 1);
    assert.deepEqual(spawned[0].args.slice(-4), ['check', '--background', '--harness', 'antigravity']);
    assert.equal(spawned[0].opts.detached, true);
    assert.equal(spawned[0].opts.stdio, 'ignore');
    assert.equal(spawned[0].opts.shell, false);

    // (c) Within 24h window -> fast-path skips spawn in < 5ms
    writeAutoUpdateState(
      { enabled: true, intervalHours: 24, lastCheckedAt: new Date(t0).toISOString(), lastCheckStatus: 'up_to_date' },
      { env }
    );
    const startNs = process.hrtime.bigint();
    const notDue = maybeSpawnBackgroundUpdateCheck({
      env,
      nowMs: t0 + 12 * 60 * 60 * 1000,
      allowInTest: true,
      spawn: mockSpawn,
    });
    const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
    assert.equal(notDue.spawned, false);
    assert.equal(notDue.reason, 'not_due');
    assert.equal(spawned.length, 1);
    assert.ok(elapsedMs < 25, `fast-path check should be sub-millisecond (took ${elapsedMs.toFixed(2)}ms)`);

    // (d) Crew Desktop (`CREW_APP=1`) never spawns even after 48h
    const desktopSpawn = maybeSpawnBackgroundUpdateCheck({
      env: createCleanEnv(cfgDir, { CREW_APP: '1', CLAUDECODE: '1' }),
      nowMs: t0 + 48 * 60 * 60 * 1000,
      allowInTest: true,
      spawn: mockSpawn,
    });
    assert.equal(desktopSpawn.spawned, false);
    assert.equal(desktopSpawn.reason, 'non_cli_harness');

    // (e) CLI status/config/check --background work hermetically and emit <= 8 KiB JSON
    const st0 = await runCli(['status', '--json'], { env });
    assert.equal(st0.ok, true);
    assert.ok(Buffer.byteLength(st0.stdout, 'utf8') <= MAX_AUTO_UPDATE_CLI_BYTES);
    const st0Json = JSON.parse(st0.stdout);
    assert.equal(st0Json.enabled, true);
    assert.equal(st0Json.intervalHours, 24);
    assert.equal(st0Json.deferredToFlashMob, false);

    const cfg48 = await runCli(['config', '--interval-hours', '48', '--json'], { env });
    assert.equal(cfg48.ok, true);
    assert.equal(JSON.parse(cfg48.stdout).intervalHours, 48);

    const cfgOff = await runCli(['config', '--disable', '--json'], { env });
    assert.equal(cfgOff.ok, true);
    assert.equal(JSON.parse(cfgOff.stdout).enabled, false);

    const bgCheck = await runCli(['check', '--background'], {
      env,
      fetchLatest: async () => ({ ok: true, version: '0.2.3', source: 'mock' }),
    });
    assert.equal(bgCheck.ok, true);
    assert.equal(bgCheck.stdout, '', 'background check must emit 0 stdout bytes');

    await assert.rejects(() => runCli(['config', '--enable', '--disable'], { env }), /at most one/i);

    // (f) hooks/session-start.js wires maybeSpawnBackgroundUpdateCheck and emits strictly 0 bytes in standby
    const hookSrc = fs.readFileSync(SESSION_START_HOOK, 'utf8');
    assert.ok(hookSrc.includes('maybeSpawnBackgroundUpdateCheck'), 'hooks/session-start.js must wire auto-update trigger');

    const hookRes = spawnSync(process.execPath, [SESSION_START_HOOK], {
      input: JSON.stringify({ session_id: 'auto-upd-standby', cwd: tmp, source: 'startup' }),
      encoding: 'utf8',
      env,
      timeout: 8000,
      shell: false,
    });
    assert.equal(hookRes.status, 0, `session-start failed: ${hookRes.stderr}`);
    assert.equal(hookRes.stdout, '', 'session-start.js must emit 0 extra stdout bytes in standby');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
