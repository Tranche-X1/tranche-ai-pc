# Installation de l'environnement isole Python Sidecar V1 (Tranche AI)
# Adapte d'OpenUltron (Apache-2.0) : openwakeword (CPU), WeSpeaker ResNet34 ONNX (CPU), faster-whisper (VRAM-aware RTX 3060 12 Go)

$ErrorActionPreference = "Stop"
$sidecarDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Push-Location $sidecarDir

Write-Host "[0/3] Verification de Python 3..."
& py -3 -V >$null 2>&1
if ($LASTEXITCODE -ne 0) {
    Write-Host "Python 3 non detecte. Installation automatique de Python 3.12 via winget..."
    winget install --id Python.Python.3.12 -e --accept-source-agreements --accept-package-agreements
}

Write-Host "[1/3] Creation de l'environnement virtuel Python (.venv)..."
py -3.12 -m venv .venv
if (-not (Test-Path ".venv\Scripts\python.exe")) {
    py -3 -m venv .venv
}

$venvPy = Join-Path $sidecarDir ".venv\Scripts\python.exe"
Write-Host "[2/3] Installation des dependances audio locales..."
& $venvPy -m pip install --upgrade pip
& $venvPy -m pip install -r requirements.txt

$modelsDir = Join-Path $sidecarDir "models"
New-Item -ItemType Directory -Force -Path $modelsDir | Out-Null
$onnxTarget = Join-Path $modelsDir "wespeaker_resnet34.onnx"

if (-not (Test-Path -LiteralPath $onnxTarget)) {
    Write-Host "[3/3] Telechargement HTTPS du modele WeSpeaker VoxCeleb ResNet34 ONNX (CC BY 4.0)..."
    $modelUrl = "https://huggingface.co/WeSpeaker/wespeaker-voxceleb-resnet34-LM/resolve/main/voxceleb_resnet34_LM.onnx"
    Invoke-WebRequest -Uri $modelUrl -OutFile $onnxTarget -UseBasicParsing
} else {
    Write-Host "[3/3] Modele WeSpeaker ONNX deja present."
}

Pop-Location
Write-Host "SIDECAR_V1_READY"
