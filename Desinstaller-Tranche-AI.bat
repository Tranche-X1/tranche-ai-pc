@echo off
chcp 65001 >nul
title Desinstallation de Tranche AI
setlocal

set "INSTALL_DIR=%~dp0"
if "%INSTALL_DIR:~-1%"=="\" set "INSTALL_DIR=%INSTALL_DIR:~0,-1%"

echo ==================================================
echo      DESINSTALLATEUR - TRANCHE AI
echo ==================================================
echo Dossier cible : "%INSTALL_DIR%"
echo.

:: Protection absolue du dossier source projets (F:\Agent IA)
echo %INSTALL_DIR% | findstr /I /C:"\Agent IA\" >nul 2>&1
if not errorlevel 1 (
    echo [PROTEGE] Impossible de desinstaller le dossier source projets "Agent IA".
    pause
    exit /b 1
)

if exist "%INSTALL_DIR%\Rapport Bounty_Bug" (
    echo [PROTEGE] Ce dossier est un depot source de developpement. Suppression bloquee.
    pause
    exit /b 1
)

if not exist "%INSTALL_DIR%\.tranche-installed" (
    echo [PROTEGE] Marqueur .tranche-installed absent. Suppression bloquee par securite.
    pause
    exit /b 1
)

:: Garde-fou securite fiable via PowerShell
powershell -NoProfile -Command "$p=Join-Path '%INSTALL_DIR%' 'package.json'; if(-not (Test-Path $p)){ exit 1 }; $j=Get-Content $p -Raw | ConvertFrom-Json; if($j.name -ne 'tranche-ai'){ exit 1 }"
if errorlevel 1 (
    echo [ERREUR] Ce dossier ne semble pas etre une installation Tranche AI.
    echo Desinstallation annulee par securite.
    pause
    exit /b 1
)

set /p CONFIRM="Tapez OUI pour desinstaller completement Tranche AI : "
if /i not "%CONFIRM%"=="OUI" (
    echo Desinstallation annulee.
    pause
    exit /b 0
)

echo.
echo [1/3] Arret du serveur Tranche AI...
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*Tranche AI*webServer.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"

echo [2/3] Suppression des raccourcis Bureau...
powershell -NoProfile -Command "$desk=[Environment]::GetFolderPath('Desktop'); foreach($n in @('Tranche AI.lnk','Tranche AI Barre Vocale.lnk')){ $p=Join-Path $desk $n; if(Test-Path $p){ Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue } }"

echo [3/3] Suppression du dossier d installation...
echo Desinstallation terminee. Cette fenetre va se fermer.

:: Suppression differee propre hors du dossier courant (gere les espaces)
cd /d "%TEMP%"
start "" /min powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 2; Remove-Item -LiteralPath '%INSTALL_DIR%' -Recurse -Force -ErrorAction SilentlyContinue"
exit /b 0
