/**
 * Host half of the desktop title bar plugin.
 *
 * The bar itself is browser presentation, but restarting DSH needs a process
 * that outlives the one answering the click: this module registers a route the
 * bar posts to, and that route hands the actual work to a short-lived script
 * started through WMI. WMI is the only spawn path proven here to survive its
 * parent's death - a plain detached child is reaped with the process group.
 *
 * The restart keeps the window as the user left it: a maximized window comes
 * back maximized, a windowed one comes back windowed. The application itself
 * persists no window state - it always builds a 1280x820 window - so the helper
 * reads the placement of the live window before killing it and re-applies it to
 * the window the relaunched process creates.
 * @module index
 */

import { spawn } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'

/** Row name this package answers to. */
export const name = 'desktop-titlebar'

/** The restart route is the only service this half needs. */
export const inject = ['webServer']

/** Path the bar posts to. */
const RESTART_PATH = '/dsh-titlebar/restart'

/** Milliseconds the helper waits before it kills the running application. */
const KILL_DELAY_MS = 1500

/** Milliseconds the helper waits for the relaunched window before giving up. */
const WINDOW_TIMEOUT_MS = 60000

/**
 * Environment variables that may name the Host's listening port. The helper
 * uses it to confirm the relaunched app is actually serving again; when none is
 * set the restart waits on the window alone.
 */
const PORT_ENV = ['DSH_WEB_PORT', 'DSH_PORT'] as const

/** The slice of the Host web server this plugin uses. */
interface WebServerLike {
  register(route: {
    readonly kind: 'exact'
    readonly path: string
    readonly handler: (request: IncomingMessage, response: ServerResponse) => void
  }): () => void
}

/**
 * Write a JSON response, tolerating a socket the client already dropped.
 * @param response - the Host response.
 * @param status - HTTP status code.
 * @param payload - body, serialized as JSON.
 */
function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  if (response.writableEnded) return
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(body.byteLength),
  })
  response.end(body)
}

/**
 * Read the Host's listening port from the environment, when it is known.
 * @returns the port, or 0 when no candidate variable is set.
 */
function readPort(): number {
  for (const key of PORT_ENV) {
    const value = Number.parseInt(process.env[key] ?? '', 10)
    if (Number.isInteger(value) && value > 0 && value < 65536) return value
  }
  return 0
}

/**
 * Build the PowerShell body of the helper.
 *
 * It reads the live window's placement, kills the application, starts it again,
 * and re-applies the placement. `showCmd` 3 is SW_SHOWMAXIMIZED; anything else
 * is left alone, so a windowed restart needs no second step.
 * @param executable - absolute path of the desktop executable.
 * @param windowName - process name without its extension.
 * @param port - the Host's listening port, or 0 when unknown.
 * @returns the script text.
 */
function helperScript(executable: string, windowName: string, port: number): string {
  const quote = (value: string): string => `'${value.replaceAll("'", "''")}'`
  return [
    "# Errors are logged, not fatal: this script runs headless after the app is",
    "# gone, so a thrown error leaves the desktop with no window and no message.",
    "$ErrorActionPreference = 'Continue'",
    `$exe = ${quote(executable)}`,
    `$windowName = ${quote(windowName)}`,
    `$port = ${String(port)}`,
    `$log = ${quote(join(tmpdir(), 'dsh-titlebar-restart.log'))}`,
    'function Write-Log([string]$message) {',
    '  try { Add-Content -LiteralPath $log -Value ((Get-Date).ToString("HH:mm:ss") + " " + $message) -ErrorAction SilentlyContinue } catch {}',
    '}',
    'Write-Log "restart requested; exe=$exe port=$port"',
    '',
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class DshWindow {',
    '  [StructLayout(LayoutKind.Sequential)]',
    '  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }',
    '  [StructLayout(LayoutKind.Sequential)]',
    '  public struct POINT { public int X; public int Y; }',
    '  [StructLayout(LayoutKind.Sequential)]',
    '  public struct WINDOWPLACEMENT {',
    '    public int length; public int flags; public int showCmd;',
    '    public POINT ptMinPosition; public POINT ptMaxPosition; public RECT rcNormalPosition;',
    '  }',
    '  [DllImport("user32.dll")]',
    '  public static extern bool GetWindowPlacement(IntPtr handle, ref WINDOWPLACEMENT placement);',
    '  [DllImport("user32.dll")]',
    '  public static extern bool ShowWindow(IntPtr handle, int command);',
    '  [DllImport("user32.dll")]',
    '  public static extern bool SetWindowPos(IntPtr handle, IntPtr after, int x, int y, int width, int height, uint flags);',
    '  public static int ShowCommand(IntPtr handle) {',
    '    WINDOWPLACEMENT placement = new WINDOWPLACEMENT();',
    '    placement.length = Marshal.SizeOf(typeof(WINDOWPLACEMENT));',
    '    return GetWindowPlacement(handle, ref placement) ? placement.showCmd : 0;',
    '  }',
    '  public static int[] NormalRect(IntPtr handle) {',
    '    WINDOWPLACEMENT placement = new WINDOWPLACEMENT();',
    '    placement.length = Marshal.SizeOf(typeof(WINDOWPLACEMENT));',
    '    if (!GetWindowPlacement(handle, ref placement)) return new int[0];',
    '    return new int[] { placement.rcNormalPosition.Left, placement.rcNormalPosition.Top,',
    '      placement.rcNormalPosition.Right - placement.rcNormalPosition.Left,',
    '      placement.rcNormalPosition.Bottom - placement.rcNormalPosition.Top };',
    '  }',
    '}',
    '"@',
    '',
    'function Get-MainWindow {',
    '  $found = Get-Process -Name $windowName -ErrorAction SilentlyContinue |',
    '    Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } |',
    '    Select-Object -First 1',
    '  if ($null -eq $found) { return [IntPtr]::Zero }',
    '  return $found.MainWindowHandle',
    '}',
    '',
    `Start-Sleep -Milliseconds ${String(KILL_DELAY_MS)}`,
    '$handle = Get-MainWindow',
    '$maximized = $false',
    '$rect = @()',
    'if ($handle -ne [IntPtr]::Zero) {',
    '  $maximized = ([DshWindow]::ShowCommand($handle) -eq 3)',
    '  $rect = [DshWindow]::NormalRect($handle)',
    '}',
    '',
    '# The Host runs as ELECTRON_RUN_AS_NODE; a relaunch that inherits it would',
    '# start the executable as a Node script instead of the desktop app.',
    'Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue',
    'Remove-Item Env:DSH_DESKTOP_NODE_EXECUTABLE -ErrorAction SilentlyContinue',
    '',
    '# The order matters more than the force does.',
    '#',
    '# Electron decides a renderer "crashed" when that renderer dies while the',
    '# main process is still alive: it writes a crash report and flashes an error',
    '# box. Killing children first therefore produces a dialog even though the',
    '# kill itself succeeded. Taking the main process first removes the witness -',
    '# the children become orphans and are reaped quietly, which is why the',
    '# original one-line taskkill never showed an error.',
    '#',
    '# The main process is the one with a visible top-level window. It goes first;',
    '# whatever is left afterwards is cleaned up by pid, with the same retry loop',
    '# that fixed the "did not stop" case.',
    '#',
    '# The id is read defensively because CIM and Get-Process name it differently',
    '# (ProcessId vs Id); a mixed list once passed $null to taskkill, which failed',
    '# and aborted the script before the relaunch. Nothing here may throw either:',
    '# a kill that cannot happen must not cost the restart.',
    'function Get-LeftIds {',
    '  $ids = @()',
    '  try {',
    '    $ids += @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |',
    '      Where-Object { $_.Name -eq "$windowName.exe" } |',
    '      ForEach-Object { [int]$_.ProcessId })',
    '  } catch {}',
    '  try {',
    '    $ids += @(Get-Process -Name $windowName -ErrorAction SilentlyContinue |',
    '      ForEach-Object { [int]$_.Id })',
    '  } catch {}',
    '  @($ids | Where-Object { $_ -gt 0 -and $_ -ne $PID } | Sort-Object -Unique)',
    '}',
    '',
    '# The main process: the copy that owns a visible window. Falls back to the',
    '# oldest copy, which is the one the user launched.',
    'function Get-MainId {',
    '  $windowed = @(Get-Process -Name $windowName -ErrorAction SilentlyContinue |',
    '    Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero })',
    '  if ($windowed.Count -gt 0) { return [int]$windowed[0].Id }',
    '  $all = @(Get-LeftIds)',
    '  if ($all.Count -eq 0) { return 0 }',
    '  return [int]$all[0]',
    '}',
    '',
    '$mainId = Get-MainId',
    'Write-Log "main process id=$mainId"',
    'if ($mainId -gt 0) {',
    '  # No /T here: the tree must not be walked, or the children die first and',
    '  # the crash dialog comes back.',
    '  try { & taskkill /F /PID $mainId 2>$null | Out-Null } catch {}',
    '  try { Stop-Process -Id $mainId -Force -ErrorAction SilentlyContinue } catch {}',
    '}',
    '',
    '# With the main process gone the survivors are orphans nothing reports on.',
    'for ($i = 0; $i -lt 20; $i++) {',
    '  $ids = @(Get-LeftIds)',
    '  if ($ids.Count -eq 0) { break }',
    '  foreach ($id in $ids) {',
    '    try { & taskkill /F /PID $id 2>$null | Out-Null } catch {}',
    '    try { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue } catch {}',
    '  }',
    '  Start-Sleep -Milliseconds 400',
    '}',
    '# A survivor is a note, not an abort: the relaunch below still gets its',
    '# chance, and throwing here used to leave nothing running at all.',
    '$survivors = @(Get-LeftIds).Count',
    'Write-Log "kill loop done; survivors=$survivors"',
    '# Give Windows a moment to release the socket before the new copy binds it.',
    'Start-Sleep -Milliseconds 400',
    '$launchTime = (Get-Date).AddSeconds(-2)',
    'try {',
    '  Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe) | Out-Null',
    '  Write-Log "relaunched"',
    '} catch {',
    '  Write-Log ("relaunch failed: " + $_.Exception.Message)',
    '}',
    '',
    '# A relaunch only counts once a NEW copy is up and serving. Waiting on a',
    '# window alone races a still-busy port: the old window can still be seen, the',
    '# new instance then dies quietly, and the desktop is left with only the tray',
    '# icon. The window is therefore taken only from a process started after launch.',
    'function Get-NewMainWindow([datetime]$since) {',
    '  foreach ($candidate in @(Get-Process -Name $windowName -ErrorAction SilentlyContinue)) {',
    '    if ($candidate.MainWindowHandle -eq [IntPtr]::Zero) { continue }',
    '    # StartTime throws for a process this account may not inspect; such a',
    '    # candidate simply cannot be proven new, so it is skipped.',
    '    try {',
    '      if ($candidate.StartTime -gt $since) { return $candidate.MainWindowHandle }',
    '    } catch { continue }',
    '  }',
    '  return [IntPtr]::Zero',
    '}',
    'function Test-Port {',
    '  if ($port -le 0) { return $true }',
    '  try {',
    '    $client = New-Object System.Net.Sockets.TcpClient',
    '    $task = $client.ConnectAsync("127.0.0.1", $port)',
    '    $up = $task.Wait(400) -and $client.Connected',
    '    $client.Close()',
    '    return $up',
    '  } catch { return $false }',
    '}',
    `$deadline = (Get-Date).AddMilliseconds(${String(WINDOW_TIMEOUT_MS)})`,
    '$handle = [IntPtr]::Zero',
    'while ((Get-Date) -lt $deadline) {',
    '  $handle = Get-NewMainWindow $launchTime',
    '  if ($handle -ne [IntPtr]::Zero -and (Test-Port)) { break }',
    '  Start-Sleep -Milliseconds 250',
    '}',
    'if ($handle -eq [IntPtr]::Zero) {',
    '  Write-Log "no new window appeared before the deadline"',
    '}',
    'if ($handle -ne [IntPtr]::Zero) {',
    '  Write-Log "new window ready"',
    '  # The window is still settling into its first layout; act after that.',
    '  Start-Sleep -Milliseconds 700',
    '  if ($maximized) {',
    '    [DshWindow]::ShowWindow($handle, 3) | Out-Null',
    '  } elseif ($rect.Count -eq 4) {',
    '    [DshWindow]::SetWindowPos($handle, [IntPtr]::Zero, $rect[0], $rect[1], $rect[2], $rect[3], 0x0004) | Out-Null',
    '  }',
    '}',
    '',
    'Write-Log "helper finished"',
    'Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue',
    '',
  ].join('\r\n')
}

/**
 * Write the helper: a hidden PowerShell worker plus the VBScript that starts it
 * invisibly.
 *
 * The VBScript is not decoration. WMI starts console programs with a visible
 * console window, and a program launched from that console dies with it -
 * closing the black window used to close DSH. `wscript` is a GUI-subsystem
 * host, so nothing is drawn, and the PowerShell it starts with window style 0
 * stays invisible too.
 * @param executable - absolute path of the desktop executable.
 * @param port - the Host's listening port, or 0 when unknown.
 * @returns absolute path of the VBScript launcher.
 */
function writeHelper(executable: string, port: number): string {
  const windowName = basename(executable).replace(/\.exe$/iu, '')
  const worker = join(tmpdir(), 'dsh-titlebar-restart.ps1')
  const launcher = join(tmpdir(), 'dsh-titlebar-restart.vbs')
  writeFileSync(worker, helperScript(executable, windowName, port), 'utf8')
  const command = `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "${worker}"`
  const lines = [
    'Set shell = CreateObject("WScript.Shell")',
    `shell.Run "${command.replaceAll('"', '""')}", 0, False`,
    'CreateObject("Scripting.FileSystemObject").DeleteFile WScript.ScriptFullName',
    '',
  ]
  writeFileSync(launcher, lines.join('\r\n'), 'utf8')
  return launcher
}

/**
 * Ask WMI to start the helper outside this process tree.
 * @param script - absolute path of the helper script.
 * @returns the invocation child process.
 */
function startHelper(script: string): ReturnType<typeof spawn> {
  // `//B` keeps wscript silent: no window, no error dialogs.
  const command = `$ErrorActionPreference='Stop'; Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'wscript.exe //B "${script}"' } | Out-Null`
  return spawn('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-WindowStyle', 'Hidden',
    '-Command', command,
  ], { stdio: 'ignore', windowsHide: true })
}

/**
 * Register the restart route.
 * @param ctx - Host Cordis context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => {
    const server = ctx.get('webServer') as WebServerLike | undefined
    if (server === undefined) return () => {}

    const handler = (request: IncomingMessage, response: ServerResponse): void => {
      // The body carries nothing; drain it so the socket can be reused.
      request.resume()
      if (request.method !== 'POST') {
        sendJson(response, 405, { error: 'method not allowed' })
        return
      }
      if (process.platform !== 'win32') {
        sendJson(response, 501, { error: 'restart is only implemented on Windows' })
        return
      }
      const executable = process.execPath
      if (!executable.toLowerCase().endsWith('.exe') || !existsSync(executable)) {
        sendJson(response, 500, { error: 'cannot locate the desktop executable' })
        return
      }
      try {
        const script = writeHelper(executable, readPort())
        const child = startHelper(script)
        child.on('error', (error: unknown) => {
          console.warn('[dsh-desktop-titlebar] restart helper failed', error)
        })
      } catch (error) {
        console.warn('[dsh-desktop-titlebar] restart failed', error)
        sendJson(response, 500, { error: 'restart failed' })
        return
      }
      // The helper waits first, so this answer reaches the bar before the app goes away.
      sendJson(response, 202, { status: 'restarting', delaySeconds: KILL_DELAY_MS / 1000 })
    }

    const dispose = server.register({ kind: 'exact', path: RESTART_PATH, handler })
    return () => { dispose() }
  }, 'desktop-titlebar: restart route')
}
