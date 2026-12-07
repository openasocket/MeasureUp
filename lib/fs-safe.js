'use strict';
/**
 * Shared zero-dependency filesystem safety helpers for MeasureUp.
 *
 * Enforces fail-closed `lstatSync` symlink checks (ancestor chains, leaf targets,
 * and recursive directory trees), bounded regular-file UTF-8 reads (`O_NOFOLLOW`
 * where supported), plain-object JSON parsing, atomic `O_CREAT|O_EXCL|O_NOFOLLOW`
 * sibling-temp writes with fsync and guaranteed `.tmp` cleanup on failure,
 * `O_APPEND|O_NOFOLLOW` appends, symlink-safe tree/file copies, and `$CREW_CONFIG_DIR`
 * path resolution.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DARWIN_SYSTEM_SYMLINKS = new Set(['/var', '/tmp', '/etc']);

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function assertNonEmptyPath(targetPath, label) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) {
    throw new Error(`Invalid ${label || 'path'}: expected non-empty path without null bytes`);
  }
}

/**
 * Inspect `targetPath` via `fs.lstatSync` without following symlinks.
 * Throws if `targetPath` is a symlink (including dangling symlinks); returns `null` on `ENOENT`.
 */
function assertNotSymlinkIfExists(targetPath, label = 'path') {
  assertNonEmptyPath(targetPath, label);
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refused symlink at ${label}: ${targetPath}`);
    }
    return st;
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Walk every path component from `stopDir` (or filesystem root) down to `targetPath`
 * and verify no component is a symlink. Skips macOS system root symlinks (`/var`,
 * `/tmp`, `/etc`) only when they are intermediate ancestors, never when they are the leaf.
 */
function assertNoAncestorSymlinks(targetPath, label = 'path', stopDir = null) {
  assertNonEmptyPath(targetPath, label);
  const resolved = path.resolve(targetPath);
  const root = path.parse(resolved).root;
  const stop = stopDir ? path.resolve(stopDir) : root;
  const chain = [];
  let current = resolved;
  while (true) {
    chain.push(current);
    if (current === stop || current === root) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const p of chain.reverse()) {
    if (process.platform === 'darwin' && p !== resolved && DARWIN_SYSTEM_SYMLINKS.has(p)) {
      continue;
    }
    assertNotSymlinkIfExists(p, label);
  }
}

const DEFAULT_MAX_TREE_DEPTH = 64;
const DEFAULT_MAX_TREE_ENTRIES = 50000;

/**
 * Walk an existing directory tree iteratively with `fs.lstatSync` (never following
 * symlinks) and throw immediately if the root or any nested file/subdirectory is a symlink,
 * or if depth/entry caps or directory `(dev, ino)` cycles are encountered.
 * Returns `null` if `rootPath` does not exist (`ENOENT`).
 */
function assertNoSymlinksInTree(rootPath, label = 'directory tree', opts = {}) {
  const rootStat = assertNotSymlinkIfExists(rootPath, label);
  if (!rootStat || !rootStat.isDirectory()) return rootStat;

  const options = isPlainObject(opts) ? opts : {};
  const maxDepth = Number.isInteger(options.maxDepth) && options.maxDepth >= 1
    ? options.maxDepth
    : DEFAULT_MAX_TREE_DEPTH;
  const maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries >= 1
    ? options.maxEntries
    : DEFAULT_MAX_TREE_ENTRIES;

  const visitedDirs = new Set();
  if (typeof rootStat.dev === 'number' && typeof rootStat.ino === 'number') {
    visitedDirs.add(`${rootStat.dev}:${rootStat.ino}`);
  }

  let visitedEntries = 0;
  const stack = [{ dir: path.resolve(rootPath), depth: 0 }];
  while (stack.length > 0) {
    const { dir: currentDir, depth } = stack.pop();
    if (depth > maxDepth) {
      throw new Error(`Directory depth limit (${maxDepth}) exceeded in ${label}: ${currentDir}`);
    }
    const entries = fs.readdirSync(currentDir).sort().reverse();
    for (const entryName of entries) {
      visitedEntries += 1;
      if (visitedEntries > maxEntries) {
        throw new Error(`Directory entry limit (${maxEntries}) exceeded in ${label}: ${rootPath}`);
      }
      const entryPath = path.join(currentDir, entryName);
      const st = fs.lstatSync(entryPath);
      if (st.isSymbolicLink()) {
        throw new Error(`Refused nested symlink in ${label}: ${entryPath}`);
      }
      if (st.isDirectory()) {
        if (typeof st.dev === 'number' && typeof st.ino === 'number') {
          const dirKey = `${st.dev}:${st.ino}`;
          if (visitedDirs.has(dirKey)) {
            throw new Error(`Directory cycle detected in ${label}: ${entryPath}`);
          }
          visitedDirs.add(dirKey);
        }
        if (depth + 1 > maxDepth) {
          throw new Error(`Directory depth limit (${maxDepth}) exceeded in ${label}: ${entryPath}`);
        }
        stack.push({ dir: entryPath, depth: depth + 1 });
      }
    }
  }
  return rootStat;
}

function readRegularBufferBounded(filePath, maxBytes, label = 'file', stopDir = null) {
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new Error(`Invalid maxBytes for ${label}: ${maxBytes}`);
  }
  assertNoAncestorSymlinks(filePath, label, stopDir);
  const resolved = path.resolve(filePath);
  const st = fs.lstatSync(resolved);
  if (st.isSymbolicLink()) {
    throw new Error(`Refused symlink at ${label}: ${filePath}`);
  }
  if (!st.isFile()) {
    throw new Error(`Invalid ${label}: must be a regular file (${filePath})`);
  }
  if (st.size > maxBytes) {
    throw new Error(`Invalid ${label}: size ${st.size} bytes exceeds ${maxBytes} byte limit (${filePath})`);
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(resolved, openFlags);
  try {
    const fdSt = fs.fstatSync(fd);
    if (!fdSt.isFile()) {
      throw new Error(`Invalid ${label}: must be a regular file (${filePath})`);
    }
    if (fdSt.size > maxBytes) {
      throw new Error(`Invalid ${label}: size ${fdSt.size} bytes exceeds ${maxBytes} byte limit (${filePath})`);
    }
    if (maxBytes === 0) {
      const probe = Buffer.alloc(1);
      if (fs.readSync(fd, probe, 0, 1, 0) > 0) {
        throw new Error(`Invalid ${label}: content exceeds 0 byte limit (${filePath})`);
      }
      return Buffer.alloc(0);
    }
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(65536, maxBytes + 1));
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) {
        throw new Error(`Invalid ${label}: content exceeds ${maxBytes} byte limit (${filePath})`);
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Read a UTF-8 regular file after verifying no ancestor or leaf symlinks exist,
 * `st.isFile()` holds, `O_NOFOLLOW` open succeeds, and byte size does not exceed `maxBytes`.
 */
function readRegularFileBounded(filePath, maxBytes, label = 'file', stopDir = null) {
  return readRegularBufferBounded(filePath, maxBytes, label, stopDir).toString('utf8');
}

/**
 * Read a bounded JSON file and assert that the parsed root value is a plain JSON object.
 */
function readJsonObjectBounded(filePath, maxBytes, label = 'JSON file', stopDir = null) {
  const raw = readRegularFileBounded(filePath, maxBytes, label, stopDir);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${label} (${filePath}): ${err && err.message ? err.message : String(err)}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Invalid ${label} (${filePath}): expected a JSON object`);
  }
  return parsed;
}

function writeFullBufferSync(fd, buf) {
  let offset = 0;
  while (offset < buf.length) {
    const written = fs.writeSync(fd, buf, offset, buf.length - offset);
    if (written <= 0) {
      throw new Error('Short write while flushing file descriptor');
    }
    offset += written;
  }
}

/**
 * Atomically write `content` to `filePath` via an exclusive (`O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW`)
 * sibling `.tmp` file named with `crypto.randomBytes(6)`, `fsyncSync`, POSIX `chmodSync`,
 * pre-rename symlink re-check, and guaranteed `.tmp` cleanup on failure (never unlinking an
 * unrelated pre-existing file on `EEXIST`).
 */
function writeAtomicNoFollow(filePath, content, label = 'file', mode = 0o600, stopDir = null) {
  if (typeof content !== 'string' && !Buffer.isBuffer(content)) {
    throw new TypeError(`Invalid content for ${label}: expected string or Buffer`);
  }
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  assertNoAncestorSymlinks(resolved, label, stopDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const tmpName = `.${path.basename(resolved)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  let createdTmp = false;

  try {
    const hasPosixOpenFlags =
      typeof fs.constants.O_CREAT === 'number' &&
      typeof fs.constants.O_EXCL === 'number' &&
      typeof fs.constants.O_WRONLY === 'number';

    if (hasPosixOpenFlags) {
      const openFlags =
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        fs.constants.O_WRONLY |
        (fs.constants.O_NOFOLLOW || 0);
      const fd = fs.openSync(tmpPath, openFlags, mode);
      createdTmp = true;
      try {
        writeFullBufferSync(fd, buf);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } else {
      fs.writeFileSync(tmpPath, buf, { mode, flag: 'wx' });
      createdTmp = true;
    }

    if (process.platform !== 'win32') {
      fs.chmodSync(tmpPath, mode);
    }
    assertNoAncestorSymlinks(resolved, label, stopDir);
    assertNotSymlinkIfExists(resolved, label);
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    if (createdTmp) {
      try {
        const st = fs.lstatSync(tmpPath);
        if (!st.isSymbolicLink() && st.isFile()) {
          fs.unlinkSync(tmpPath);
        }
      } catch {
        // Best-effort cleanup if tmpPath was already removed
      }
    }
    throw err;
  }
}

/**
 * Append `content` to `filePath` without following symlinks (`O_WRONLY|O_CREAT|O_APPEND|O_NOFOLLOW`).
 */
function appendNoFollow(filePath, content, label = 'file', mode = 0o600, stopDir = null) {
  if (typeof content !== 'string' && !Buffer.isBuffer(content)) {
    throw new TypeError(`Invalid content for ${label}: expected string or Buffer`);
  }
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  assertNoAncestorSymlinks(resolved, label, stopDir);
  const existing = assertNotSymlinkIfExists(resolved, label);
  if (existing && !existing.isFile()) {
    throw new Error(`Invalid ${label}: must be a regular file (${filePath})`);
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const openFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_APPEND |
    (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(resolved, openFlags, mode);
  try {
    const fdSt = fs.fstatSync(fd);
    if (!fdSt.isFile()) {
      throw new Error(`Invalid ${label}: must be a regular file (${filePath})`);
    }
    writeFullBufferSync(fd, buf);
  } finally {
    fs.closeSync(fd);
  }
}

const MAX_COPY_FILE_BYTES = 64 * 1024 * 1024;

/**
 * Copy a single regular file without following symlinks on either source or destination.
 * Uses `O_NOFOLLOW` bounded read and atomic sibling-temp rename at destination.
 */
function safeCopyFile(srcFile, destFile, label = 'file', stopDir = null) {
  assertNoAncestorSymlinks(srcFile, `${label} source`, stopDir);
  const srcSt = assertNotSymlinkIfExists(srcFile, `${label} source`);
  if (!srcSt || !srcSt.isFile()) {
    throw new Error(`Invalid ${label} source: must be a regular file (${srcFile})`);
  }
  assertNoAncestorSymlinks(destFile, `${label} destination`, stopDir);
  const destSt = assertNotSymlinkIfExists(destFile, `${label} destination`);
  if (destSt && destSt.isDirectory()) {
    throw new Error(`Invalid ${label} destination: unexpected directory at file target (${destFile})`);
  }
  const buf = readRegularBufferBounded(srcFile, MAX_COPY_FILE_BYTES, `${label} source`, stopDir);
  const mode = process.platform !== 'win32' ? (srcSt.mode & 0o777) || 0o644 : 0o644;
  writeAtomicNoFollow(destFile, buf, `${label} destination`, mode, stopDir);
}

/**
 * Recursively copy `srcPath` (file or directory) to `destPath` without following any symlinks.
 * Validates source and destination ancestor chains AND verifies zero nested symlinks exist
 * inside either `srcPath` or any existing `destPath` before copying with `dereference: false`.
 */
function safeCopyTree(srcPath, destPath, label = 'directory tree', stopDir = null) {
  assertNoAncestorSymlinks(srcPath, `${label} source`, stopDir);
  const srcSt = assertNoSymlinksInTree(srcPath, `${label} source`);
  if (!srcSt) {
    throw new Error(`Missing ${label} source: ${srcPath}`);
  }
  assertNoAncestorSymlinks(destPath, `${label} destination`, stopDir);
  assertNoSymlinksInTree(destPath, `${label} destination`);

  if (srcSt.isFile()) {
    safeCopyFile(srcPath, destPath, label, stopDir);
    return;
  }
  if (!srcSt.isDirectory()) {
    throw new Error(`Unsupported ${label} source type: ${srcPath}`);
  }

  fs.mkdirSync(path.dirname(path.resolve(destPath)), { recursive: true });
  fs.cpSync(srcPath, destPath, { recursive: true, force: true, dereference: false });
}

function getHomeDir(env = process.env) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  const fromEnv = [safeEnv.HOME, safeEnv.USERPROFILE].find(
    (v) => typeof v === 'string' && v.trim() !== ''
  );
  return fromEnv ? fromEnv.trim() : os.homedir();
}

/**
 * Resolve the Crew configuration root directory supporting `CREW_CONFIG_DIR`,
 * optional `homeOverride`, `XDG_CONFIG_HOME`, and `HOME` / `USERPROFILE` fallbacks.
 */
function resolveCrewConfigDir(env = process.env, homeOverride = null) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  if (safeEnv.CREW_CONFIG_DIR && String(safeEnv.CREW_CONFIG_DIR).trim()) {
    return path.resolve(String(safeEnv.CREW_CONFIG_DIR).trim());
  }
  const home = homeOverride || getHomeDir(safeEnv);
  const configBase =
    !homeOverride && safeEnv.XDG_CONFIG_HOME && String(safeEnv.XDG_CONFIG_HOME).trim()
      ? path.resolve(String(safeEnv.XDG_CONFIG_HOME).trim())
      : path.join(home, '.config');
  return path.join(configBase, 'crew');
}

module.exports = {
  DARWIN_SYSTEM_SYMLINKS,
  isPlainObject,
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  assertNoSymlinksInTree,
  readRegularFileBounded,
  readJsonObjectBounded,
  writeAtomicNoFollow,
  appendNoFollow,
  safeCopyFile,
  safeCopyTree,
  getHomeDir,
  resolveCrewConfigDir,
};
