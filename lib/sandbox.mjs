import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

function findBin(candidates) {
  for (const p of candidates) {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {}
  }
  return null;
}

let cachedCaps = null;

export function sandboxCapabilities() {
  if (cachedCaps) return cachedCaps;
  const unshareBin = findBin(['/usr/bin/unshare', '/bin/unshare']);
  const chrootBin = findBin(['/usr/bin/chroot', '/usr/sbin/chroot', '/sbin/chroot']);
  const setprivBin = findBin(['/usr/bin/setpriv', '/bin/setpriv']);
  let nodeBin = process.execPath;
  try { nodeBin = fs.realpathSync(process.execPath); } catch {}
  const nodeBinDir = path.dirname(nodeBin);

  let available = false;
  let reason = null;
  if (!unshareBin || !chrootBin || !setprivBin) {
    reason = 'Missing Linux namespace tools (unshare, chroot, or setpriv)';
  } else {
    const probe = spawnSync(
      unshareBin,
      ['--user', '--map-root-user', '--mount', '--pid', '--fork', '--net', '--uts', '--ipc', '/bin/true'],
      { timeout: 5000, stdio: 'pipe' }
    );
    if (probe.status === 0) {
      available = true;
    } else {
      reason = String(probe.stderr || probe.error || 'unshare probe failed').trim().slice(0, 200);
    }
  }

  cachedCaps = {
    available,
    mode: available ? 'linux-namespaces' : 'unavailable',
    reason,
    unshareBin,
    chrootBin,
    setprivBin,
    nodeBin,
    nodeBinDir,
    namespaces: available ? ['user', 'mount', 'pid', 'net', 'ipc', 'uts'] : [],
    chroot: available,
    capabilitiesDropped: available,
    networkDisabled: available,
    readOnlySystem: available,
    realDeskMounted: false,
  };
  return cachedCaps;
}

export function publicSandboxInfo() {
  const c = sandboxCapabilities();
  return {
    available: c.available,
    mode: c.mode,
    reason: c.reason,
    namespaces: c.namespaces,
    chroot: c.chroot,
    capabilitiesDropped: c.capabilitiesDropped,
    networkDisabled: c.networkDisabled,
    readOnlySystem: c.readOnlySystem,
    realDeskMounted: false,
  };
}

function parseNodeTestSummary(output, exitCode, timedOut) {
  if (timedOut) return 'Timed out in isolated sandbox';
  const totalM = output.match(/tests\s+(\d+)/);
  const passM = output.match(/pass\s+(\d+)/);
  const failM = output.match(/fail\s+(\d+)/);
  if (totalM && passM && failM) {
    const total = Number(totalM[1]);
    const passed = Number(passM[1]);
    const failed = Number(failM[1]);
    return failed > 0
      ? failed + ' of ' + total + ' test(s) failed (' + passed + ' passed)'
      : passed + '/' + total + ' test(s) passed';
  }
  return exitCode === 0 ? 'Exited 0' : 'Exited with code ' + exitCode;
}

export async function runInSandbox({ forkDir, args, timeoutMs = 15000, maxOutput = 32768 }) {
  const caps = sandboxCapabilities();
  const cmdLabel = args.join(' ');
  const isolation = publicSandboxInfo();
  if (!caps.available) {
    return {
      ok: false,
      exitCode: -1,
      timedOut: false,
      durationMs: 0,
      command: cmdLabel,
      stdout: '',
      stderr: 'Linux namespace sandbox unavailable: ' + (caps.reason || 'unsupported host'),
      summary: 'Sandbox unavailable; refused unisolated execution',
      isolation,
    };
  }

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ust-sb-'));
  const rootDir = path.join(tmpBase, 'root');
  for (const sub of ['desk', 'usr', 'lib', 'lib64', 'bin', 'tmp', 'dev']) {
    fs.mkdirSync(path.join(rootDir, sub), { recursive: true });
  }

  const enterScript = path.join(tmpBase, 'enter.sh');
  const scriptBody = [
    '#!/bin/sh',
    'set -e',
    'ROOT="$1"',
    'DESK="$2"',
    'NODE_BIN_DIR="$3"',
    'CHROOT_BIN="$4"',
    'SETPRIV_BIN="$5"',
    'shift 5',
    'mount --bind "$ROOT" "$ROOT"',
    'mount --bind "$DESK" "$ROOT/desk"',
    'mount --bind /usr "$ROOT/usr"',
    'mount -o remount,ro,bind "$ROOT/usr"',
    'mount --bind /lib "$ROOT/lib"',
    'mount -o remount,ro,bind "$ROOT/lib"',
    'mount --bind /bin "$ROOT/bin"',
    'mount -o remount,ro,bind "$ROOT/bin"',
    'if [ -d /lib64 ]; then',
    '  mount --bind /lib64 "$ROOT/lib64"',
    '  mount -o remount,ro,bind "$ROOT/lib64"',
    'fi',
    'mount -t tmpfs -o size=64m tmpfs "$ROOT/tmp"',
    'for d in null zero urandom random; do',
    '  touch "$ROOT/dev/$d"',
    '  mount --bind "/dev/$d" "$ROOT/dev/$d"',
    'done',
    'exec "$CHROOT_BIN" "$ROOT" "$SETPRIV_BIN" --no-new-privs --inh-caps -all --ambient-caps -all --bounding-set -all /usr/bin/env -i PATH="$NODE_BIN_DIR:/usr/bin:/bin" HOME=/desk TMPDIR=/tmp /bin/sh -c \'cd /desk && exec "$@"\' sh "$@"',
    '',
  ].join('\n');
  fs.writeFileSync(enterScript, scriptBody, { mode: 0o700 });

  const start = Date.now();
  try {
    const res = await new Promise((resolve) => {
      const child = spawn(
        caps.unshareBin,
        [
          '--user', '--map-root-user', '--mount', '--pid', '--fork', '--net', '--uts', '--ipc',
          enterScript, rootDir, path.resolve(forkDir), caps.nodeBinDir, caps.chrootBin, caps.setprivBin,
          ...args,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'], detached: true }
      );
      let stdout = '';
      let stderr = '';
      let timedOut = false;

      const append = (cur, chunk) => {
        if (cur.length >= maxOutput) return cur;
        return (cur + chunk.toString('utf8')).slice(0, maxOutput);
      };
      child.stdout.on('data', (c) => { stdout = append(stdout, c); });
      child.stderr.on('data', (c) => { stderr = append(stderr, c); });

      const timer = setTimeout(() => {
        timedOut = true;
        try { process.kill(-child.pid, 'SIGKILL'); } catch {
          try { child.kill('SIGKILL'); } catch {}
        }
      }, timeoutMs);

      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({ exitCode: -1, timedOut, stdout, stderr: (stderr + '\n' + String(err.message || err)).trim() });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ exitCode: code ?? -1, timedOut, stdout, stderr });
      });
    });

    const durationMs = Date.now() - start;
    const combined = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
    const ok = !res.timedOut && res.exitCode === 0;
    return {
      ok,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      durationMs,
      command: cmdLabel,
      stdout: res.stdout.trim(),
      stderr: res.stderr.trim(),
      summary: parseNodeTestSummary(combined, res.exitCode, res.timedOut),
      isolation,
    };
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }
}

export function findTestFiles(rootDir) {
  const out = [];
  function walk(dir, prefix) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const rel = prefix ? prefix + '/' + e.name : e.name;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, rel);
      else if (/\.test\.(mjs|js)$/.test(e.name)) out.push(rel);
    }
  }
  walk(rootDir, '');
  return out.sort();
}

export async function runProjectTestsInSandbox(forkDir, testFiles) {
  const files = testFiles && testFiles.length ? testFiles : findTestFiles(forkDir);
  if (!files.length) return null;
  const sandboxPaths = files.map((f) => '/desk/' + f.replace(/^\/+/, ''));
  return runInSandbox({
    forkDir,
    args: ['node', '--test', '--test-reporter=spec', ...sandboxPaths],
  });
}
