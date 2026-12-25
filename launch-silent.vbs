Option Explicit
Dim fso, sh, root, mode, http, i, nodeCmd, psCmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

root = fso.GetParentFolderName(WScript.ScriptFullName)
mode = "main"
If WScript.Arguments.Count > 0 Then
    If LCase(WScript.Arguments(0)) = "overlay" Then
        mode = "overlay"
    End If
End If

Function IsGatewayUp()
    On Error Resume Next
    Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
    http.setTimeouts 500, 500, 500, 1000
    http.Open "GET", "http://127.0.0.1:3020/api/health", False
    http.Send
    IsGatewayUp = (Err.Number = 0 And http.Status = 200)
    Err.Clear
    On Error GoTo 0
End Function

If Not IsGatewayUp() Then
    sh.CurrentDirectory = root
    nodeCmd = "node """ & root & "\src\gateway\webServer.js"""
    sh.Run nodeCmd, 0, False
    For i = 1 To 24
        WScript.Sleep 250
        If IsGatewayUp() Then Exit For
    Next
End If

If mode = "overlay" Then
    psCmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -STA -File """ & root & "\overlay-bar.ps1"""
Else
    psCmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & root & "\launch-window.ps1"" -Mode main"
End If
sh.Run psCmd, 0, False
