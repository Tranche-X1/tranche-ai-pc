@echo off
powershell -NoProfile -WindowStyle Hidden -Command "Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'node.exe' -and $_.CommandLine -like '*Tranche AI*webServer.js*') -or ($_.Name -eq 'python.exe' -and ($_.CommandLine -like '*Tranche AI*voice_sidecar.py*' -or $_.CommandLine -like '*Tranche AI*pilot_worker.py*')) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
timeout /t 1 /nobreak >nul
wscript.exe "%~dp0launch-silent.vbs"
exit /b 0
