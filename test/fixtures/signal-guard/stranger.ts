import { spawnSync } from 'node:child_process';

/**
 * A /bin/sleep that leads a group of its own and whose parent has exited, so it belongs to launchd/init, not to this
 * worker: a stranger. Signal it only with SIGCONT, which is harmless if the guard is broken, and end it with
 * endStranger.
 */
export function startStranger(): number {
  const script = "const c=require('child_process').spawn('/bin/sleep',['30'],{detached:true,stdio:'ignore'});c.unref();process.stdout.write(String(c.pid))";
  const pid = Number(spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' }).stdout.trim());
  if (!Number.isInteger(pid) || pid <= 1) throw new Error(`could not start a stranger process (got ${pid})`);
  return pid;
}

/**
 * /bin/kill, not process.kill: the guard (rightly) refuses a stranger, so the cleanup goes around it, by pid, and only
 * while that pid is still alive (a dead one can be reused). Signal 0 sends nothing, so the guard lets it through.
 */
export function endStranger(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 1) return;
  try { process.kill(pid, 0); } catch { return; }
  spawnSync('/bin/kill', ['-KILL', String(pid)]);
}
