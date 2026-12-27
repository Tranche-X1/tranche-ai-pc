Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
baseDir = fso.GetParentFolderName(WScript.ScriptFullName)
mode = ""
If WScript.Arguments.Count > 0 Then mode = LCase(WScript.Arguments(0))

exePath = baseDir & "\tranche-ai-rust.exe"
If Not fso.FileExists(exePath) Then
    exePath = baseDir & "\target\release\tranche-ai-rust.exe"
End If
If fso.FileExists(exePath) Then
    shell.CurrentDirectory = baseDir
    shell.Run """" & exePath & """", 0, False
    WScript.Sleep 600
    If mode = "overlay" Then
        overlayScript = baseDir & "\overlay-bar.ps1"
        If fso.FileExists(overlayScript) Then
            shell.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -STA -File """ & overlayScript & """", 0, False
        End If
    Else
        shell.Run "http://127.0.0.1:3020", 1, False
    End If
Else
    MsgBox "Binaire introuvable : " & exePath, 48, "Tranche AI Rust"
End If
