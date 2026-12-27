Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
baseDir = fso.GetParentFolderName(WScript.ScriptFullName)
exePath = baseDir & "\tranche-ai-rust.exe"
If Not fso.FileExists(exePath) Then
    exePath = baseDir & "\target\release\tranche-ai-rust.exe"
End If
If fso.FileExists(exePath) Then
    shell.CurrentDirectory = baseDir
    shell.Run """" & exePath & """", 0, False
    WScript.Sleep 600
    shell.Run "http://127.0.0.1:3020", 1, False
Else
    MsgBox "Binaire introuvable : " & exePath, 48, "Tranche AI Rust"
End If
