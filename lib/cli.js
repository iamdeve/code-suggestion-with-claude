'use strict';
const { spawn, execFile } = require('child_process');

function quoteForCmd(arg) {
  // Arguments here are flags, model names and file paths: never contain double quotes.
  return /^[A-Za-z0-9_\-.:\\/=]+$/.test(arg) ? arg : `"${arg}"`;
}

/**
 * Runs the Claude Code CLI once, feeding the prompt on stdin.
 * Returns { stdout, stderr, code } or rejects with an Error whose .kind is
 * 'not-found' | 'timeout' | 'cancelled' | 'spawn'.
 */
function runClaude({ cliPath, args, input, cwd, env, timeoutMs, onChild }) {
  return new Promise((resolve, reject) => {
    const isWin = process.platform === 'win32';
    // npm installs claude as a .cmd shim on Windows, which Node can only start through a shell.
    const useShell = isWin && !/\.exe$/i.test(cliPath);
    let child;
    try {
      child = useShell
        ? spawn([cliPath, ...args].map(quoteForCmd).join(' '), [], { cwd, env, shell: true, windowsHide: true })
        : spawn(cliPath, args, { cwd, env, windowsHide: true });
    } catch (e) {
      e.kind = 'spawn';
      return reject(e);
    }

    let stdout = '';
    let stderr = '';
    let done = false;
    let cancelled = false;
    let timedOut = false;

    const kill = () => {
      if (done) return;
      if (isWin && child.pid) execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
      else child.kill('SIGTERM');
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    if (onChild) {
      onChild({
        cancel: () => {
          cancelled = true;
          kill();
        },
      });
    }

    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(value);
    };
    const fail = (kind, message) => {
      const e = new Error(message);
      e.kind = kind;
      e.stderr = stderr;
      finish(reject, e);
    };

    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (e) => {
      if (e.code === 'ENOENT') fail('not-found', `Could not start "${cliPath}"`);
      else fail('spawn', e.message);
    });
    child.on('close', (code) => {
      if (cancelled) return fail('cancelled', 'Cancelled');
      if (timedOut) return fail('timeout', 'Timed out');
      // cmd.exe reports a missing program through exit code 1 and this message.
      if (useShell && code !== 0 && /is not recognized as an internal or external command/i.test(stderr)) {
        return fail('not-found', `Could not start "${cliPath}"`);
      }
      if (!useShell && code === 127) return fail('not-found', `Could not start "${cliPath}"`);
      finish(resolve, { stdout, stderr, code });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

module.exports = { runClaude, quoteForCmd };
