/**
 * dsh-window-restart — host half.
 *
 * The desktop shell (`app.asar/lib/main.js`) exposes no IPC for restarting or
 * for reading/writing the window rectangle, and its menus are built inside the
 * read-only shell. Everything here therefore stays *outside* the shell:
 *
 *  - `bin/window-keeper.ps1` is spawned once per Host lifetime and samples the
 *    shell's main window through user32 (`GetWindowPlacement`/`SetWindowPos`),
 *    so the size/position survives a restart without touching the shell.
 *  - `bin/restart.ps1` is spawned when the "More -> restart" item is used; it
 *    terminates every process running the shell executable and starts it
 *    again — a real quit + launch, not a page reload.
 *
 * Both scripts live in this package, so a Desktop auto-update (which replaces
 * `app.asar`) cannot remove them. The setting and the saved rectangle live in
 * `$DSH_HOME/dsh-window-restart/`, which an update never touches either.
 *
 * @module dsh-window-restart
 */

import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const name = 'window-restart'

/** The route registry is the only Host service this plugin needs. */
export const inject = ['webServer']

/** Request header that marks a call as coming from this plugin's own client. */
const CLIENT_HEADER = 'x-dsh-window-restart'

/** Package root, used to locate the two PowerShell helpers. */
const packageRoot =
  import.meta.dirname ?? path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/u, '$1'))

/** `$DSH_HOME`, matching every other desktop-side consumer. */
function dshHome() {
  return process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
}

/** Directory holding this plugin's data: settings, the saved rectangle, logs. */
function dataDir() {
  return path.join(dshHome(), 'dsh-window-restart')
}

/**
 * Directory this plugin used under its previous name.
 *
 * The plugin was called `dsh-desktop-tools` until 2026-12-13. Existing installs
 * still have `settings.json` and `window.json` there; reading through to it
 * keeps a renamed install from silently forgetting the saved rectangle.
 */
function legacyDataDir() {
  return path.join(dshHome(), 'dsh-desktop-tools')
}

/** Absolute path of a bundled helper script. */
function helper(name) {
  return path.join(packageRoot, 'bin', name)
}

/**
 * Windows PowerShell executable.
 *
 * The Desktop Host may run with a trimmed PATH, so `spawn('powershell.exe')`
 * can fail with ENOENT even though the shell is present; resolve it from
 * `%SystemRoot%` and keep the bare name as a fallback.
 */
function powershell() {
  const root = process.env.SystemRoot ?? process.env.windir
  if (root !== undefined && root !== '') {
    return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  }
  return 'powershell.exe'
}

/** Structured log line; the Desktop shell shows Host stdout in its console. */
function log(...args) {
  console.log('[dsh-window-restart]', ...args)
}

/** Defaults: window memory starts enabled, matching the requested behaviour. */
const DEFAULT_SETTINGS = { rememberWindow: true }

/**
 * Read `settings.json`; a missing or malformed file falls back to the defaults.
 *
 * The previous name's directory is consulted only when the current one has no
 * settings file, so a rename migrates instead of resetting the preference.
 */
async function readSettings() {
  for (const dir of [dataDir(), legacyDataDir()]) {
    try {
      const parsed = JSON.parse(await readFile(path.join(dir, 'settings.json'), 'utf8'))
      return { rememberWindow: parsed?.rememberWindow !== false }
    } catch {
      // Try the next location; a malformed file there still falls back below.
    }
  }
  return { ...DEFAULT_SETTINGS }
}

/**
 * The saved window rectangle, or null when there is none to restore.
 *
 * Same migration rule as the settings: a rectangle written under the previous
 * name still restores after an upgrade.
 */
async function readSavedWindow() {
  for (const dir of [dataDir(), legacyDataDir()]) {
    try {
      return JSON.parse(await readFile(path.join(dir, 'window.json'), 'utf8'))
    } catch {
      // Try the next location.
    }
  }
  return null
}

/** Write `settings.json` atomically. */
async function writeSettings(next) {
  const dir = dataDir()
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, 'settings.json')
  const temporary = `${file}.tmp`
  await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  await rename(temporary, file)
  return next
}

/** Read a JSON request body with a hard cap. */
async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 64 * 1024) throw new Error('body too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** JSON reply helper. */
function reply(res, code, payload) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(payload))
}

/**
 * Spawn the window keeper for one Host lifetime.
 *
 * `detached` must stay off: on Windows a detached PowerShell child exits
 * immediately without running the script (measured), while a plain child with
 * ignored stdio runs fine and still outlives this process through `unref()`.
 *
 * @returns the child process.
 */
function startWindowKeeper() {
  const dir = dataDir()
  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    helper('window-keeper.ps1'),
    '-ParentPid',
    String(process.ppid),
    '-DataFile',
    path.join(dir, 'window.json'),
    '-LogFile',
    path.join(dir, 'window-keeper.log'),
    '-LockFile',
    path.join(dir, 'window-keeper.lock'),
    '-Enabled',
    '1',
  ]
  const child = spawn(powershell(), args, { stdio: 'ignore', windowsHide: true })
  child.on('error', (error) => log('window keeper spawn error', String(error)))
  child.unref()
  log('window keeper started', { pid: child.pid, parentPid: process.ppid })
  return child
}

/** `%TEMP%`, matching the launcher's `ExpandEnvironmentStrings("%TEMP%")`. */
function tempDir() {
  return os.tmpdir()
}

/** File the relaunch worker reads its parameters from. */
function restartRequestFile() {
  return path.join(tempDir(), 'dsh-window-restart-request.json')
}

/** Explorer executable; kept for the documented manual fallback path. */
function explorer() {
  const root = process.env.SystemRoot ?? process.env.windir
  if (root !== undefined && root !== '') {
    return path.join(root, 'explorer.exe')
  }
  return 'explorer.exe'
}

/** Task Scheduler client shipped with Windows. */
function schtasks() {
  const root = process.env.SystemRoot ?? process.env.windir
  if (root !== undefined && root !== '') {
    return path.join(root, 'System32', 'schtasks.exe')
  }
  return 'schtasks.exe'
}

/**
 * Windows Script Host (GUI subsystem), used as the task entry point so the
 * restart never leaves a console window behind.
 */
function wscript() {
  const root = process.env.SystemRoot ?? process.env.windir
  if (root !== undefined && root !== '') {
    return path.join(root, 'System32', 'wscript.exe')
  }
  return 'wscript.exe'
}

/** Fixed task name; a re-created task replaces the previous one. */
const RESTART_TASK = 'DshWindowRestart'

/** A start time a few minutes ahead; the task is triggered manually. */
function nextStartTime() {
  const at = new Date(Date.now() + 5 * 60 * 1000)
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
}

/** Run schtasks and resolve with whether it succeeded. */
function runSchtasks(args) {
  return new Promise((resolve) => {
    const child = spawn(schtasks(), args, { stdio: 'ignore', windowsHide: true })
    child.on('error', (error) => resolve({ ok: false, error: String(error) }))
    child.on('exit', (code) => resolve({ ok: code === 0, code }))
  })
}

/**
 * Spawn the restart hand-off.
 *
 * The Host runs inside a Windows Job Object owned by the shell's main process,
 * so a helper that terminates the main process is terminated with it: measured
 * `IsProcessInJob` = true for every Host child, and restart.log used to stop at
 * "stopping main pid=…" with no relaunch. A scheduled task is created by the
 * Task Scheduler service and therefore lives outside that job (measured: its
 * process runs in session 1, interactive, as the signed-in user). The worker
 * then kills the shell, relaunches it, and records the boot timing.
 *
 * @returns the request that was written and how it was dispatched.
 */
async function scheduleRestart() {
  const dir = dataDir()
  const logFile = path.join(dir, 'restart.log')
  const shellPid = process.ppid
  const executable = process.execPath
  const requestFile = restartRequestFile()
  // wscript.exe is a GUI subsystem host: it has no console window, unlike
  // powershell.exe (console subsystem), which is why the task used to leave a
  // visible terminal on screen whose close also took the relaunched shell down.
  const command = `"${wscript()}" "${helper('restart-launcher.vbs')}"`
  const request = {
    shellPid,
    executable,
    logFile,
    requestedAt: new Date().toISOString(),
    taskName: RESTART_TASK,
    command,
  }

  // Written synchronously: the task is created in the next step and may start
  // the worker before this handler returns.
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(requestFile, `${JSON.stringify(request, null, 2)}\n`, 'utf8')
  } catch (error) {
    log('restart request write failed', String(error))
  }

  const created = await runSchtasks([
    '/create',
    '/tn',
    RESTART_TASK,
    '/tr',
    command,
    '/sc',
    'once',
    '/st',
    nextStartTime(),
    '/f',
  ])
  if (created.ok) {
    const ran = await runSchtasks(['/run', '/tn', RESTART_TASK])
    log('restart dispatched through the task scheduler', { task: RESTART_TASK, ran })
    if (ran.ok) {
      return { shellPid, executable, logFile, requestFile, task: RESTART_TASK, via: 'schtasks', ok: true }
    }
    log('restart task could not be started; falling back to a direct helper')
  } else {
    log('restart task creation failed; falling back to a direct helper', created)
  }

  // Fallback: the helper still cleans up and relaunches, but it lives in the
  // job, so the relaunch may not survive. Never leave the shell un-killed.
  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    helper('restart.ps1'),
    '-ShellPid',
    String(shellPid),
    '-Exe',
    executable,
    '-LogFile',
    logFile,
  ]
  const child = spawn(powershell(), args, { stdio: 'ignore', windowsHide: true })
  child.on('error', (error) => log('restart fallback spawn error', String(error)))
  child.unref()
  log('restart dispatched through the direct fallback', { helperPid: child.pid })
  return { shellPid, executable, logFile, requestFile, task: RESTART_TASK, via: 'direct', ok: true }
}

/**
 * Mount the Host routes and the window keeper.
 * @param ctx - context with `webServer`.
 */
export function apply(ctx) {
  /** Current keeper child, or undefined while memory is off. */
  let keeper

  const stopKeeper = () => {
    if (keeper === undefined) return
    try {
      if (keeper.pid !== undefined) process.kill(keeper.pid)
      log('window keeper stopped', { pid: keeper.pid })
    } catch (error) {
      log('window keeper stop failed', String(error))
    }
    keeper = undefined
  }

  const ensureKeeper = (remember) => {
    if (!remember) {
      stopKeeper()
      return
    }
    if (keeper !== undefined) return
    try {
      keeper = startWindowKeeper()
    } catch (error) {
      log('window keeper spawn failed', String(error))
    }
  }

  ctx.effect(() => {
    mkdir(dataDir(), { recursive: true }).catch((error) => log('data dir failed', String(error)))
  }, 'dsh-window-restart: data dir')

  ctx.effect(() => {
    // Read the stored setting once per activation; later changes go through
    // the PUT route below and take effect immediately.
    let disposed = false
    readSettings()
      .then((settings) => {
        // The read is asynchronous: a disable that happens first must not be
        // followed by a keeper that nobody owns any more.
        if (!disposed) ensureKeeper(settings.rememberWindow)
      })
      .catch((error) => log('settings read failed', String(error)))
    return () => {
      disposed = true
      stopKeeper()
    }
  }, 'dsh-window-restart: window keeper')

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: '/dsh-window-restart',
        handler: async (req, res) => {
          const url = new URL(req.url ?? '/', 'http://dsh')
          try {
            if (url.pathname === '/dsh-window-restart/restart') {
              if (req.method !== 'POST') return reply(res, 405, { ok: false, error: 'POST only' })
              if (req.headers[CLIENT_HEADER] !== '1') return reply(res, 403, { ok: false, error: 'missing client header' })
              const scheduled = await scheduleRestart()
              return reply(res, 202, { ok: true, ...scheduled })
            }
            if (url.pathname === '/dsh-window-restart/settings') {
              if (req.method === 'PUT' || req.method === 'POST') {
                if (req.headers[CLIENT_HEADER] !== '1') return reply(res, 403, { ok: false, error: 'missing client header' })
                const body = await readJsonBody(req)
                const current = await readSettings()
                const next = {
                  rememberWindow:
                    typeof body?.rememberWindow === 'boolean' ? body.rememberWindow : current.rememberWindow,
                }
                await writeSettings(next)
                ensureKeeper(next.rememberWindow)
                return reply(res, 200, { ok: true, settings: next })
              }
              return reply(res, 200, { ok: true, settings: await readSettings() })
            }
            if (url.pathname === '/dsh-window-restart/window') {
              return reply(res, 200, {
                ok: true,
                keeperPid: keeper?.pid ?? null,
                dataDir: dataDir(),
                saved: await readSavedWindow(),
              })
            }
            if (url.pathname === '/dsh-window-restart/ping') {
              return reply(res, 200, {
                ok: true,
                version: '3',
                pid: process.pid,
                shellPid: process.ppid,
                keeperPid: keeper?.pid ?? null,
              })
            }
            return reply(res, 404, { ok: false, error: 'unknown route' })
          } catch (error) {
            return reply(res, 500, { ok: false, error: String(error?.message ?? error) })
          }
        },
      }),
    'dsh-window-restart: routes',
  )
}
