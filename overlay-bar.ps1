# Barre Vocale Flottante Transparente Tranche AI (WPF Per-Pixel Alpha)
# Affiche uniquement les ondes lumineuses et l'orbe micro au-dessus du Bureau Windows.

Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Windows.Forms

Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class TrancheAudioRec {
    [DllImport("winmm.dll", EntryPoint = "mciSendStringA", CharSet = CharSet.Ansi)]
    public static extern int mciSendString(string lpstrCommand, StringBuilder lpstrReturnString, int uReturnLength, IntPtr hwndCallback);
}
"@

$script:scriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$gatewayBase = "http://127.0.0.1:3020"
$idleTimeoutSec = 20

function Get-GatewayAuthHeaders {
    $headers = @{}
    $envPath = Join-Path $script:scriptRoot ".env"
    if (Test-Path -LiteralPath $envPath) {
        $line = Get-Content -LiteralPath $envPath -ErrorAction SilentlyContinue | Where-Object { $_ -match '^\s*TRANCHE_API_TOKEN\s*=' } | Select-Object -First 1
        if ($line) {
            $tok = ($line -replace '^\s*TRANCHE_API_TOKEN\s*=\s*', '').Trim().Trim('"').Trim("'")
            if ($tok.Length -ge 24) {
                $headers["Authorization"] = "Bearer $tok"
            }
        }
    }
    return $headers
}

# XAML pur : fenetre 100% transparente, sans bordure, sans barre de titre
[xml]$xaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="Tranche AI - Barre Vocale"
        Width="620" Height="150"
        WindowStyle="None"
        AllowsTransparency="True"
        Background="Transparent"
        Topmost="True"
        ShowInTaskbar="False"
        ResizeMode="NoResize"
        Opacity="0">
    <Grid Background="Transparent">
        <!-- Ondes lumineuses gauche/droite -->
        <Path x:Name="WaveTop" StrokeThickness="1.8" StrokeStartLineCap="Round" StrokeEndLineCap="Round" IsHitTestVisible="False"
              Data="M 18,67 C 145,70 225,72 260,44 C 284,25 336,25 360,44 C 395,72 475,70 602,67">
            <Path.Stroke>
                <LinearGradientBrush StartPoint="0,0" EndPoint="1,0">
                    <GradientStop Color="#0094A3B8" Offset="0.0"/>
                    <GradientStop Color="#8860A5FA" Offset="0.28"/>
                    <GradientStop Color="#E8A78BFA" Offset="0.50"/>
                    <GradientStop Color="#8860A5FA" Offset="0.72"/>
                    <GradientStop Color="#0094A3B8" Offset="1.0"/>
                </LinearGradientBrush>
            </Path.Stroke>
            <Path.Effect>
                <DropShadowEffect Color="#818CF8" BlurRadius="10" ShadowDepth="0" Opacity="0.65"/>
            </Path.Effect>
        </Path>

        <Path x:Name="WaveBottom" StrokeThickness="1.8" StrokeStartLineCap="Round" StrokeEndLineCap="Round" IsHitTestVisible="False"
              Data="M 18,83 C 145,80 225,78 260,106 C 284,125 336,125 360,106 C 395,78 475,80 602,83">
            <Path.Stroke>
                <LinearGradientBrush StartPoint="0,0" EndPoint="1,0">
                    <GradientStop Color="#0094A3B8" Offset="0.0"/>
                    <GradientStop Color="#8860A5FA" Offset="0.28"/>
                    <GradientStop Color="#E8A78BFA" Offset="0.50"/>
                    <GradientStop Color="#8860A5FA" Offset="0.72"/>
                    <GradientStop Color="#0094A3B8" Offset="1.0"/>
                </LinearGradientBrush>
            </Path.Stroke>
            <Path.Effect>
                <DropShadowEffect Color="#60A5FA" BlurRadius="10" ShadowDepth="0" Opacity="0.65"/>
            </Path.Effect>
        </Path>

        <!-- Anneau externe anime -->
        <Ellipse x:Name="PulseRing" Width="88" Height="88" Stroke="#99A78BFA" StrokeThickness="1.4"
                 HorizontalAlignment="Center" VerticalAlignment="Center" Opacity="0" IsHitTestVisible="False"/>

        <!-- Orbe Micro central -->
        <Grid x:Name="MicOrb" Width="68" Height="68" HorizontalAlignment="Center" VerticalAlignment="Center" Cursor="Hand"
              ToolTip="Clic: Parler | Clic droit: Ouvrir Tranche AI | Echap: Fermer">
            <Ellipse x:Name="OrbCircle" Stroke="#55E2E8F0" StrokeThickness="1.5">
                <Ellipse.Fill>
                    <RadialGradientBrush GradientOrigin="0.32,0.28" Center="0.5,0.5" RadiusX="0.6" RadiusY="0.6">
                        <GradientStop Color="#E61E293B" Offset="0.0"/>
                        <GradientStop Color="#EC0B1020" Offset="1.0"/>
                    </RadialGradientBrush>
                </Ellipse.Fill>
                <Ellipse.Effect>
                    <DropShadowEffect x:Name="OrbGlow" Color="#818CF8" BlurRadius="26" ShadowDepth="0" Opacity="0.65"/>
                </Ellipse.Effect>
            </Ellipse>

            <!-- Icone Microphone -->
            <Canvas Width="24" Height="24" HorizontalAlignment="Center" VerticalAlignment="Center" IsHitTestVisible="False">
                <Rectangle Canvas.Left="9" Canvas.Top="2" Width="6" Height="12" RadiusX="3" RadiusY="3"
                           Stroke="#F8FAFC" StrokeThickness="1.8" Fill="Transparent"/>
                <Path Stroke="#F8FAFC" StrokeThickness="1.8" StrokeStartLineCap="Round" StrokeEndLineCap="Round"
                      Data="M 5,10 A 7,7 0 0 0 19,10"/>
                <Line X1="12" Y1="17" X2="12" Y2="21.5" Stroke="#F8FAFC" StrokeThickness="1.8" StrokeStartLineCap="Round" StrokeEndLineCap="Round"/>
            </Canvas>
        </Grid>

        <!-- Sous-titre discret uniquement pendant reponse/ecoute -->
        <TextBlock x:Name="StatusHint" Text="" Foreground="#CBD5E1" FontSize="11.5" FontFamily="Segoe UI"
                   HorizontalAlignment="Center" VerticalAlignment="Bottom" Margin="0,0,0,2"
                   TextTrimming="CharacterEllipsis" MaxWidth="520" IsHitTestVisible="False" Opacity="0.9">
            <TextBlock.Effect>
                <DropShadowEffect Color="#000000" BlurRadius="6" ShadowDepth="0" Opacity="0.9"/>
            </TextBlock.Effect>
        </TextBlock>
    </Grid>
</Window>
"@

$reader = New-Object System.Xml.XmlNodeReader $xaml
$win = [Windows.Markup.XamlReader]::Load($reader)

$waveTop = $win.FindName("WaveTop")
$waveBottom = $win.FindName("WaveBottom")
$micOrb = $win.FindName("MicOrb")
$orbCircle = $win.FindName("OrbCircle")
$orbGlow = $win.FindName("OrbGlow")
$pulseRing = $win.FindName("PulseRing")
$statusHint = $win.FindName("StatusHint")

$script:restWaveTop = "M 18,67 C 145,70 225,72 260,44 C 284,25 336,25 360,44 C 395,72 475,70 602,67"
$script:restWaveBottom = "M 18,83 C 145,80 225,78 260,106 C 284,125 336,125 360,106 C 395,78 475,80 602,83"
$script:wavePhase = 0.0

function Update-LiveWaves([int]$level) {
    $script:wavePhase += 0.34
    $norm = [Math]::Min(1.0, [Math]::Max(0.04, $level / 75.0))
    $ptsTop = New-Object System.Collections.Generic.List[string]
    $ptsBot = New-Object System.Collections.Generic.List[string]
    $steps = 24
    for ($i = 0; $i -le $steps; $i++) {
        $t = $i / $steps
        $x = [Math]::Round(18 + (602 - 18) * $t, 1)
        $env = [Math]::Sin($t * [Math]::PI)
        $orbBump = [Math]::Exp(-[Math]::Pow(($t - 0.5) / 0.11, 2)) * 28.0
        $rippleTop = [Math]::Sin($t * 14.0 + $script:wavePhase) * (4.0 + $norm * 26.0) * $env
        $rippleBot = [Math]::Sin($t * 14.0 - $script:wavePhase * 1.1) * (4.0 + $norm * 26.0) * $env
        $offTop = 7.0 + $orbBump + [Math]::Abs($rippleTop)
        $offBot = 7.0 + $orbBump + [Math]::Abs($rippleBot)
        $yTop = [Math]::Round([Math]::Max(8, 75.0 - $offTop), 1)
        $yBot = [Math]::Round([Math]::Min(142, 75.0 + $offBot), 1)
        $ptsTop.Add("$x,$yTop")
        $ptsBot.Add("$x,$yBot")
    }
    $waveTop.Data = [System.Windows.Media.Geometry]::Parse("M " + ($ptsTop -join " L "))
    $waveBottom.Data = [System.Windows.Media.Geometry]::Parse("M " + ($ptsBot -join " L "))
}

function Reset-LiveWaves {
    $waveTop.Data = [System.Windows.Media.Geometry]::Parse($script:restWaveTop)
    $waveBottom.Data = [System.Windows.Media.Geometry]::Parse($script:restWaveBottom)
}

# Positionne en bas centre au-dessus de la barre des taches
$wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$win.Left = [int]($wa.Left + ($wa.Width - $win.Width) / 2)
$win.Top = [int]($wa.Bottom - $win.Height - 10)

$script:isListening = $false
$script:isBusy = $false
$script:leaving = $false
$script:lastActivity = Get-Date
$script:speechDetected = $false
$script:recStartedAt = Get-Date
$script:lastSoundAt = Get-Date
$script:wavPath = Join-Path $env:TEMP "tranche_overlay_rec.wav"
$script:ttsPlayer = New-Object System.Windows.Media.MediaPlayer

function Start-CalmFade([double]$fromVal, [double]$toVal, [int]$ms, [scriptblock]$onDone = $null) {
    $anim = New-Object System.Windows.Media.Animation.DoubleAnimation($fromVal, $toVal, (New-Object System.Windows.Duration([TimeSpan]::FromMilliseconds($ms))))
    $ease = New-Object System.Windows.Media.Animation.QuadraticEase
    $ease.EasingMode = [System.Windows.Media.Animation.EasingMode]::EaseOut
    $anim.EasingFunction = $ease
    if ($onDone) {
        $anim.Add_Completed($onDone)
    }
    $win.BeginAnimation([System.Windows.Window]::OpacityProperty, $anim)
}

function Close-Calmly {
    if ($script:leaving) { return }
    $script:leaving = $true
    if ($script:isListening) {
        [TrancheAudioRec]::mciSendString("close tranche_mic", $null, 0, [IntPtr]::Zero) | Out-Null
    }
    Start-CalmFade $win.Opacity 0 700 { $win.Close() }
}

function Set-OrbVisual([string]$mode) {
    switch ($mode) {
        "listening" {
            $orbCircle.Stroke = [System.Windows.Media.Brushes]::MediumPurple
            $orbGlow.Color = [System.Windows.Media.Color]::FromRgb(167, 139, 250)
            $orbGlow.BlurRadius = 36
            $pulseRing.Opacity = 0.85
            $statusHint.Text = "Je t'ecoute..."
        }
        "thinking" {
            $orbCircle.Stroke = [System.Windows.Media.Brushes]::SkyBlue
            $orbGlow.Color = [System.Windows.Media.Color]::FromRgb(96, 165, 250)
            $orbGlow.BlurRadius = 32
            $pulseRing.Opacity = 0.45
            $statusHint.Text = "Reflexion..."
        }
        default {
            $orbCircle.Stroke = (New-Object System.Windows.Media.BrushConverter).ConvertFromString("#55E2E8F0")
            $orbGlow.Color = [System.Windows.Media.Color]::FromRgb(129, 140, 248)
            $orbGlow.BlurRadius = 26
            $pulseRing.Opacity = 0
            $statusHint.Text = ""
        }
    }
}

function Stop-AndSendVoice {
    if (-not $script:isListening) { return }
    $script:isListening = $false
    $script:vadTimer.Stop()
    $script:isBusy = $true
    $script:lastActivity = Get-Date
    Set-OrbVisual "thinking"

    [TrancheAudioRec]::mciSendString("stop tranche_mic", $null, 0, [IntPtr]::Zero) | Out-Null
    [TrancheAudioRec]::mciSendString("save tranche_mic `"$($script:wavPath)`"", $null, 0, [IntPtr]::Zero) | Out-Null
    [TrancheAudioRec]::mciSendString("close tranche_mic", $null, 0, [IntPtr]::Zero) | Out-Null

    try {
        if (-not (Test-Path -LiteralPath $script:wavPath)) { throw "Audio vide." }
        $bytes = [System.IO.File]::ReadAllBytes($script:wavPath)
        $b64 = [Convert]::ToBase64String($bytes)

        $authHeaders = Get-GatewayAuthHeaders

        $sttBody = @{ audioBase64 = $b64; mimeType = "audio/wav"; language = "fr" } | ConvertTo-Json -Compress
        $sttRes = Invoke-RestMethod -Uri "$gatewayBase/api/voice/transcribe" -Method Post -Headers $authHeaders -ContentType "application/json" -Body $sttBody -TimeoutSec 25
        $userText = [string]$sttRes.text
        if (-not $userText.Trim()) { throw "Rien entendu." }

        # Envoie avec source=overlay pour afficher la reponse dans la fenetre principale
        $chatBody = @{ message = $userText; taskMode = "auto"; source = "overlay" } | ConvertTo-Json -Compress
        $chatRes = Invoke-RestMethod -Uri "$gatewayBase/api/chat" -Method Post -Headers $authHeaders -ContentType "application/json" -Body $chatBody -TimeoutSec 45
        $reply = [string]$chatRes.reply

        # Nettoie le Markdown pour une diction orale fluide et rapide
        $speechText = ($reply -replace '```[\s\S]*?```', ' Bloc de code. ' -replace '[`*_~#>]', ' ' -replace '\s+', ' ').Trim()
        if ($speechText.Length -gt 380) { $speechText = $speechText.Substring(0, 380) }

        $settings = Invoke-RestMethod -Uri "$gatewayBase/api/settings" -Method Get -Headers $authHeaders -TimeoutSec 5
        $voiceId = [string]$settings.prefs.voiceId
        if (-not $voiceId) { $voiceId = "gemini:Kore" }

        $statusHint.Text = ""
        if ($voiceId -ne "browser-default" -and $speechText) {
            $ttsBody = @{ text = $speechText; voiceId = $voiceId } | ConvertTo-Json -Compress
            $ttsRes = Invoke-RestMethod -Uri "$gatewayBase/api/voice/tts" -Method Post -Headers $authHeaders -ContentType "application/json" -Body $ttsBody -TimeoutSec 20
            if ($ttsRes.success -and $ttsRes.audioBase64) {
                $ext = if ($ttsRes.mimeType -like "*mpeg*") { "mp3" } else { "wav" }
                $outAudio = Join-Path $env:TEMP "tranche_overlay_tts.$ext"
                [System.IO.File]::WriteAllBytes($outAudio, [Convert]::FromBase64String($ttsRes.audioBase64))
                $script:ttsPlayer.Open([Uri]$outAudio)
                $script:ttsPlayer.Play()
            }
        }
    } catch {
        $errMsg = $_.Exception.Message
        $rawBody = $null
        if ($_.ErrorDetails -and $_.ErrorDetails.Message) {
            $rawBody = $_.ErrorDetails.Message
        } elseif ($_.Exception.Response) {
            try {
                $sr = New-Object System.IO.StreamReader($_.Exception.Response.GetResponseStream())
                $rawBody = $sr.ReadToEnd()
                $sr.Close()
            } catch {}
        }
        if ($rawBody) {
            $parsed = $rawBody | ConvertFrom-Json -ErrorAction SilentlyContinue
            if ($parsed -and $parsed.error) { $errMsg = [string]$parsed.error }
        }
        $statusHint.Text = $errMsg
    } finally {
        $script:isBusy = $false
        $script:lastActivity = Get-Date
        Reset-LiveWaves
        $orbCircle.Stroke = (New-Object System.Windows.Media.BrushConverter).ConvertFromString("#55E2E8F0")
        $orbGlow.Color = [System.Windows.Media.Color]::FromRgb(129, 140, 248)
        $orbGlow.BlurRadius = 26
        $pulseRing.Opacity = 0
    }
}

$script:vadTimer = New-Object System.Windows.Threading.DispatcherTimer
$script:vadTimer.Interval = [TimeSpan]::FromMilliseconds(40)
$script:vadTimer.Add_Tick({
    if (-not $script:isListening) { $script:vadTimer.Stop(); Reset-LiveWaves; return }
    $sb = New-Object System.Text.StringBuilder 32
    [TrancheAudioRec]::mciSendString("status tranche_mic level", $sb, 32, [IntPtr]::Zero) | Out-Null
    $lvl = 0
    [void][int]::TryParse($sb.ToString().Trim(), [ref]$lvl)
    $now = Get-Date

    # Retour visuel reactif au niveau du micro + vagues temps reel
    Update-LiveWaves $lvl
    $orbGlow.BlurRadius = [Math]::Min(48, 26 + ($lvl * 0.25))
    $pulseRing.Opacity = [Math]::Min(1.0, 0.35 + ($lvl / 100.0))

    if ($lvl -ge 8) {
        $script:speechDetected = $true
        $script:lastSoundAt = $now
    }
    $elapsed = ($now - $script:recStartedAt).TotalSeconds
    $silenceSec = ($now - $script:lastSoundAt).TotalSeconds
    if (($script:speechDetected -and $silenceSec -ge 2.8 -and $elapsed -ge 1.8) -or $elapsed -ge 25) {
        Stop-AndSendVoice
    }
})

$micOrb.Add_MouseLeftButtonUp({
    $script:lastActivity = Get-Date
    if ($script:isBusy) { return }
    if (-not $script:isListening) {
        if (Test-Path -LiteralPath $script:wavPath) { Remove-Item -LiteralPath $script:wavPath -Force -ErrorAction SilentlyContinue }
        [TrancheAudioRec]::mciSendString("close tranche_mic", $null, 0, [IntPtr]::Zero) | Out-Null
        [TrancheAudioRec]::mciSendString("open new Type waveaudio Alias tranche_mic", $null, 0, [IntPtr]::Zero) | Out-Null
        [TrancheAudioRec]::mciSendString("set tranche_mic bitspersample 16 channels 1 samplespersec 16000 alignment 2 bytespersec 32000", $null, 0, [IntPtr]::Zero) | Out-Null
        [TrancheAudioRec]::mciSendString("record tranche_mic", $null, 0, [IntPtr]::Zero) | Out-Null
        $script:isListening = $true
        $script:speechDetected = $false
        $script:recStartedAt = Get-Date
        $script:lastSoundAt = Get-Date
        Set-OrbVisual "listening"
        $script:vadTimer.Start()
    } else {
        Stop-AndSendVoice
    }
})

# Clic droit : ouvre la fenetre complete Tranche AI ; Echap : fermeture calme
$micOrb.Add_MouseRightButtonUp({
    Start-Process "wscript.exe" -ArgumentList "`"$(Join-Path $script:scriptRoot 'launch-silent-rust.vbs')`""
})

$win.Add_KeyDown({
    if ($_.Key -eq [System.Windows.Input.Key]::Escape) {
        Close-Calmly
    }
})

# Position fixe verrouillee (aucun DragMove)
$win.Add_MouseLeftButtonDown({
    $script:lastActivity = Get-Date
})

# Minuterie de veille calme
$idleTimer = New-Object System.Windows.Threading.DispatcherTimer
$idleTimer.Interval = [TimeSpan]::FromSeconds(1)
$idleTimer.Add_Tick({
    if (-not $script:isListening -and -not $script:isBusy -and -not $script:leaving) {
        if (((Get-Date) - $script:lastActivity).TotalSeconds -ge $idleTimeoutSec) {
            Close-Calmly
        }
    }
})

$win.Add_Loaded({
    Start-CalmFade 0 1 850
    $idleTimer.Start()
})

$win.ShowDialog() | Out-Null
