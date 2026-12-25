$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$icon = Join-Path $root "public\assets\tranche-ai.ico"
$vbs = Join-Path $root "launch-silent.vbs"
$wsh = New-Object -ComObject WScript.Shell

$shortcuts = @(
    @{ Name = "Tranche AI.lnk"; Args = "`"$vbs`""; Desc = "Lancer Tranche AI (silencieux)" },
    @{ Name = "Tranche AI Barre Vocale.lnk"; Args = "`"$vbs`" overlay"; Desc = "Lancer Tranche AI en barre vocale" }
)

foreach ($item in $shortcuts) {
    $lnkPath = Join-Path $root $item.Name
    $sc = $wsh.CreateShortcut($lnkPath)
    $sc.TargetPath = "wscript.exe"
    $sc.Arguments = $item.Args
    $sc.WorkingDirectory = $root
    $sc.IconLocation = $icon
    $sc.Description = $item.Desc
    $sc.Save()
}
Write-Output "SHORTCUTS_CREATED_OK"
