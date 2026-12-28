import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'

// Node's mode bits cannot protect a new Windows file from inherited read access.
// The Windows PowerShell / .NET Framework FileStream constructor applies a
// protected ACL at creation. Verify it on that handle before copying any bytes.
// Only constant code goes on the command line. stdin is opaque UTF-8 report data.
const writePrivateFile = `
$ErrorActionPreference = 'Stop'
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User
$access = [Security.AccessControl.FileSecurity]::new()
$access.SetOwner($me)
$access.SetAccessRuleProtection($true, $false)
$access.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($me, 'FullControl', 'Allow'))
$file = [IO.FileStream]::new($env:MAESTRO_REPORT_TEMP, 'CreateNew', 'FullControl', 'None', 65536, 'None', $access)
try {
    [Console]::Out.WriteLine('created')
    $actual = $file.GetAccessControl()
    $sid = [Security.Principal.SecurityIdentifier]
    $rules = $actual.GetAccessRules($true, $true, $sid)
    if (!$actual.AreAccessRulesProtected -or $actual.GetOwner($sid).Value -ne $me.Value -or
        $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $me.Value -or
        $rules[0].AccessControlType -ne 'Allow') { throw 'Private access unavailable' }
    [Console]::OpenStandardInput().CopyTo($file)
    $file.Flush($true)
    [Console]::Out.WriteLine($file.Length)
} finally { $file.Dispose() }
`

export async function writeWindowsReport(
    path: string,
    pages: readonly string[],
    signal: AbortSignal,
    created: () => void,
) {
    const root = process.env['SystemRoot']
    if (!root) throw new Error('Missing Windows system directory')
    const child = spawn(
        join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', writePrivateFile],
        {
            windowsHide: true,
            env: { ...process.env, MAESTRO_REPORT_TEMP: path },
            stdio: ['pipe', 'pipe', 'ignore'],
            timeout: 30000,
            signal,
        },
    )
    let result = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (text: string) => {
        result += text
    })
    const closed = new Promise<boolean>(resolve => {
        let failed = false
        child.once('error', () => {
            failed = true
        })
        child.once('close', code => resolve(!failed && code === 0))
    })
    // Wait for handle release even on abort, so cleanup can remove a partial file.
    const [exited, delivered] = await Promise.all([
        closed,
        pipeline(pages, child.stdin, { signal }).then(
            () => true,
            () => false,
        ),
    ])
    const [marker, length] = result.trim().split(/\r?\n/)
    if (marker === 'created') created()
    if (
        !exited ||
        !delivered ||
        marker !== 'created' ||
        Number(length) !== pages.reduce((n, page) => n + Buffer.byteLength(page), 0)
    )
        throw new Error('Private report write failed')
}
