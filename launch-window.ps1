param(
    [string]$Mode = "main"
)

Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class TrancheWin32 {
    [DllImport("user32.dll")]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    [DllImport("user32.dll")]
    public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll")]
    public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
    [DllImport("user32.dll")]
    public static extern bool SetLayeredWindowAttributes(IntPtr hWnd, uint crKey, byte bAlpha, uint dwFlags);
    [DllImport("user32.dll", CharSet = CharSet.Auto)]
    public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
}
"@

function Find-AppBrowser {
    $candidates = @(
        "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
        "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
        "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe",
        "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
        "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
        "$env:LOCALAPPDATA\Microsoft\Edge\Application\msedge.exe"
    )
    foreach ($p in $candidates) {
        if ($p -and (Test-Path -LiteralPath $p)) {
            return $p
        }
    }
    foreach ($cmd in @("chrome", "msedge")) {
        $found = Get-Command $cmd -ErrorAction SilentlyContinue
        if ($found -and $found.Source) {
            return $found.Source
        }
    }
    return $null
}

$browser = Find-AppBrowser

if ($Mode -eq "overlay") {
    $overlayScript = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) "overlay-bar.ps1"
    Start-Process -FilePath "powershell.exe" -WindowStyle Hidden -ArgumentList @(
        "-NoProfile",
        "-ExecutionPolicy", "Bypass",
        "-STA",
        "-File", "`"$overlayScript`""
    )
    exit 0
}

# Mode application principale
if ($browser) {
    $mainProfile = Join-Path $env:LOCALAPPDATA "TrancheAI\MainWindow"
    New-Item -ItemType Directory -Force -Path $mainProfile | Out-Null
    Start-Process -FilePath $browser -ArgumentList @(
        "--user-data-dir=`"$mainProfile`"",
        "--app=http://127.0.0.1:3020",
        "--window-size=980,760",
        "--no-first-run",
        "--no-default-browser-check"
    )
    $icoPath = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) "public\assets\tranche-ai.ico"
    if (Test-Path -LiteralPath $icoPath) {
        $ico = New-Object System.Drawing.Icon($icoPath)
        for ($i = 0; $i -lt 25; $i++) {
            Start-Sleep -Milliseconds 200
            $wins = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -like "*Tranche AI*" }
            if ($wins) {
                foreach ($w in $wins) {
                    [TrancheWin32]::SendMessage($w.MainWindowHandle, 0x0080, [IntPtr]0, $ico.Handle) | Out-Null
                    [TrancheWin32]::SendMessage($w.MainWindowHandle, 0x0080, [IntPtr]1, $ico.Handle) | Out-Null
                }
                break
            }
        }
    }
} else {
    Start-Process "http://127.0.0.1:3020"
}
