@echo off
chcp 65001 >nul
title Installation de Tranche AI
setlocal

echo ==================================================
echo      INSTALLATEUR CLE EN MAIN - TRANCHE AI
echo ==================================================
echo.

:: 1. Verifie Node.js
where node >nul 2>&1
if errorlevel 1 (
    echo [!] Node.js n est pas installe sur ce PC.
    echo Tentative d installation automatique via winget...
    where winget >nul 2>&1
    if errorlevel 1 (
        echo Telechargez Node.js LTS sur https://nodejs.org puis relancez cet installateur.
        pause
        exit /b 1
    )
    winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
    if errorlevel 1 (
        echo Echec d installation automatique de Node.js. Installez-le depuis https://nodejs.org
        pause
        exit /b 1
    )
    echo Node.js installe. Fermez puis relancez cet installateur pour continuer.
    pause
    exit /b 0
)

:: 2. Choix graphique du dossier d installation
echo Selectionnez le dossier d installation dans la fenetre...
for /f "usebackq delims=" %%I in (`powershell -NoProfile -STA -Command "Add-Type -AssemblyName System.Windows.Forms; $f=New-Object System.Windows.Forms.FolderBrowserDialog; $f.Description='Choisissez le dossier ou installer Tranche AI'; $f.SelectedPath=Join-Path $env:USERPROFILE 'Tranche AI'; if($f.ShowDialog() -eq 'OK'){ $p=$f.SelectedPath; if((Split-Path $p -Leaf) -ne 'Tranche AI'){ $p=Join-Path $p 'Tranche AI' }; Write-Output $p }"`) do set "TARGET_DIR=%%I"

if "%TARGET_DIR%"=="" (
    echo Installation annulee.
    pause
    exit /b 0
)

echo.
echo [1/4] Copie des fichiers vers : "%TARGET_DIR%"
if not exist "%TARGET_DIR%" mkdir "%TARGET_DIR%"
robocopy "%~dp0." "%TARGET_DIR%" /E /XD node_modules data workspace .git "Rapport Bounty_Bug" /XF .env *.lnk /NFL /NDL /NJH /NJS /NC /NS >nul
if %errorlevel% GEQ 8 (
    echo Erreur lors de la copie des fichiers.
    pause
    exit /b 1
)

echo [2/4] Installation des dependances Node.js...
pushd "%TARGET_DIR%"
call npm install --omit=dev --no-audit --no-fund
if errorlevel 1 (
    echo Erreur lors de npm install. Verifiez votre connexion Internet.
    popd
    pause
    exit /b 1
)

echo [3/4] Configuration automatique et secrets locaux...
echo installed>%CD%\.tranche-installed
if not exist ".env" (
    node -e "const fs=require('fs'),c=require('crypto'); let t=fs.readFileSync('.env.example','utf8'); t=t.replace(/^SESSION_SECRET=.*$/m,'SESSION_SECRET='+c.randomBytes(32).toString('hex')).replace(/^TRANCHE_API_TOKEN=.*$/m,'TRANCHE_API_TOKEN='+c.randomBytes(24).toString('hex')); fs.writeFileSync('.env',t,'utf8');"
)

echo [4/4] Creation des raccourcis Bureau avec icone Ninja AI...
powershell -NoProfile -Command "$root=(Get-Location).Path; $desk=[Environment]::GetFolderPath('Desktop'); $icon=Join-Path $root 'public\assets\tranche-ai.ico'; $wsh=New-Object -ComObject WScript.Shell; foreach($it in @(@{N='Tranche AI.lnk';T='start-tranche.bat';D='Lancer Tranche AI'},@{N='Tranche AI Barre Vocale.lnk';T='start-tranche-overlay.bat';D='Tranche AI Barre Vocale'})){ $sc=$wsh.CreateShortcut((Join-Path $desk $it.N)); $sc.TargetPath=(Join-Path $root $it.T); $sc.WorkingDirectory=$root; $sc.IconLocation=$icon; $sc.Description=$it.D; $sc.WindowStyle=7; $sc.Save() }"

echo.
echo ==================================================
echo      INSTALLATION TERMINEE AVEC SUCCES !
echo ==================================================
echo Raccourcis crees sur votre Bureau Windows.
echo.
set /p LAUNCH="Lancer Tranche AI maintenant ? (O/N) : "
if /i "%LAUNCH%"=="O" (
    start "" "%TARGET_DIR%\start-tranche.bat"
)
popd
endlocal
exit /b 0
