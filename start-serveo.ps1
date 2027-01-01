param(
    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$projectDir = $PSScriptRoot
Set-Location -LiteralPath $projectDir

$server = $null
$tunnel = $null
$blankFile = $null
$runnerFile = $null
$tunnelLog = $null
$exitCode = 0

function Read-SharedText {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return '' }
    $fs = $null
    $sr = $null
    try {
        $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
        $sr = New-Object System.IO.StreamReader($fs, [System.Text.Encoding]::UTF8)
        return $sr.ReadToEnd()
    } catch {
        return ''
    } finally {
        if ($sr) { $sr.Dispose() }
        if ($fs) { $fs.Dispose() }
    }
}

function Remove-Ansi {
    param([string]$Text)
    return ($Text -replace '\x1B\[[0-9;]*[A-Za-z]', '')
}

function Remove-TempFile {
    param([string]$Path)
    if ($Path -and (Test-Path -LiteralPath $Path)) {
        try { Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue } catch { }
    }
}

try {
    try { $Host.UI.RawUI.WindowTitle = 'ShareMovie (Serveo) - 关闭本窗口即停止服务' } catch { }

    # 防止重复开启：已有 Serveo 隧道或 3000 端口被占用时直接提示
    $existingSsh = @(Get-CimInstance Win32_Process -Filter "Name='ssh.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine -match 'serveo\.net' })
    if ($existingSsh.Count -gt 0) {
        throw '检测到已经有一个 Serveo 隧道在运行（可能之前的 ShareMovie 窗口还开着）。请先关闭原来的窗口，再双击本脚本。'
    }
    $listeners = @(Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue)
    if ($listeners.Count -gt 0) {
        $ownerPid = $listeners[0].OwningProcess
        throw "端口 3000 已被占用（进程 PID $ownerPid）。请先关闭占用它的程序，再双击本脚本。"
    }

    $pythonCmd = Get-Command python.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $pythonCmd) { $pythonCmd = Get-Command python -ErrorAction SilentlyContinue | Select-Object -First 1 }
    if (-not $pythonCmd) { throw '没有找到 Python。请先安装 Python 3.10 或更高版本，并确保 python 在 PATH 中。' }
    $pythonExe = $pythonCmd.Source

    $sshCmd = Get-Command ssh.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $sshCmd) { throw '没有找到 OpenSSH 客户端（ssh.exe）。请在 Windows 可选功能中启用 OpenSSH 客户端。' }
    $sshExe = $sshCmd.Source

    $keyPath = Join-Path $env:USERPROFILE '.ssh\id_ed25519'
    if (-not (Test-Path -LiteralPath $keyPath)) { throw "没有找到 Serveo 专用密钥：$keyPath。请先完成 SSH 公钥配置。" }
    if (-not (Test-Path -LiteralPath (Join-Path $projectDir 'server.py'))) { throw '当前目录下没有 server.py，请确认脚本放在 ShareMoive 项目根目录。' }

    Write-Host '正在启动 ShareMovie 本地服务...' -ForegroundColor Cyan
    $serverPsi = New-Object System.Diagnostics.ProcessStartInfo
    $serverPsi.FileName = $pythonExe
    $serverPsi.Arguments = 'server.py'
    $serverPsi.WorkingDirectory = $projectDir
    $serverPsi.UseShellExecute = $false
    $serverPsi.CreateNoWindow = $false
    $server = [System.Diagnostics.Process]::Start($serverPsi)

    $ready = $false
    for ($i = 0; $i -lt 60; $i++) {
        if ($server.HasExited) { throw "本地服务启动失败（退出码 $($server.ExitCode)）。请查看上方 Python 报错。" }
        try {
            $resp = Invoke-WebRequest -Uri 'http://127.0.0.1:3000/' -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop
            if ($resp.StatusCode -eq 200) { $ready = $true; break }
        } catch { }
        Start-Sleep -Milliseconds 250
    }
    if (-not $ready) { throw '本地服务在 15 秒内没有就绪，请检查 3000 端口或 Python 输出。' }
    Write-Host '本地服务已就绪（http://localhost:3000）。' -ForegroundColor Green

    $runId = "$PID"
    $tunnelLog = Join-Path $env:TEMP "sharemovie-serveo-$runId.log"
    $blankFile = Join-Path $env:TEMP "sharemovie-serveo-blank-$runId.txt"
    $runnerFile = Join-Path $env:TEMP "sharemovie-serveo-run-$runId.cmd"
    [System.IO.File]::WriteAllText($blankFile, ("`r`n" * 8), [System.Text.Encoding]::ASCII)
    $sshLine = '"' + $sshExe + '" -o ServerAliveInterval=15 -o StrictHostKeyChecking=accept-new -R 80:127.0.0.1:3000 serveo.net < "' + $blankFile + '" > "' + $tunnelLog + '" 2>&1'
    $cdLine = 'cd /d "' + $projectDir + '"'
    $cmdLines = @('@echo off', $cdLine, $sshLine)
    [System.IO.File]::WriteAllLines($runnerFile, $cmdLines, [System.Text.Encoding]::ASCII)

    $url = $null
    $maxAttempts = 8
    for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
        Remove-Item -LiteralPath $tunnelLog -Force -ErrorAction SilentlyContinue
        Write-Host "正在连接 Serveo 隧道...（第 $attempt 次）" -ForegroundColor Cyan
        $tunnelPsi = New-Object System.Diagnostics.ProcessStartInfo
        $tunnelPsi.FileName = Join-Path $env:SystemRoot 'System32\cmd.exe'
        $tunnelPsi.Arguments = '/d /c ""' + $runnerFile + '""'
        $tunnelPsi.WorkingDirectory = $projectDir
        $tunnelPsi.UseShellExecute = $false
        $tunnelPsi.CreateNoWindow = $false
        $tunnel = [System.Diagnostics.Process]::Start($tunnelPsi)

        $limited = $false
        $deadline = (Get-Date).AddSeconds(40)
        while ((Get-Date) -lt $deadline) {
            $logText = Read-SharedText -Path $tunnelLog
            if ($logText -match 'https://[A-Za-z0-9\-]+\.(?:serveousercontent\.com|serveo\.net)') { $url = $Matches[0]; break }
            if ($logText -match 'limited to 3 active tunnels') { $limited = $true; break }
            if ($logText -match 'Permission denied') { throw 'Serveo 认证失败。请确认 ~/.ssh/id_ed25519 已登记到 Serveo 控制台。' }
            if ($tunnel.HasExited) {
                Start-Sleep -Milliseconds 300
                $logText = Read-SharedText -Path $tunnelLog
                if ($logText -match 'limited to 3 active tunnels') { $limited = $true; break }
                $cleanLog = (Remove-Ansi $logText).Trim()
                throw "Serveo 隧道启动失败。`n$cleanLog"
            }
            Start-Sleep -Milliseconds 300
        }
        if ($url) { break }
        if ($limited) {
            if ($tunnel -and -not $tunnel.HasExited) {
                & "$env:SystemRoot\System32\taskkill.exe" /PID $tunnel.Id /T /F 2>$null | Out-Null
            }
            if ($attempt -lt $maxAttempts) {
                Write-Host "Serveo 的旧会话还占着名额，30 秒后自动重试（$attempt/$maxAttempts）..." -ForegroundColor Yellow
                Start-Sleep -Seconds 30
                continue
            }
            throw 'Serveo 免费账号的 3 条活跃隧道名额已满（通常是之前的旧会话还没释放）。请等 1～2 分钟后再双击本脚本。'
        }
        $cleanLog = (Remove-Ansi (Read-SharedText -Path $tunnelLog)).Trim()
        throw "等待 Serveo 分配地址超时。`n$cleanLog"
    }
    if (-not $url) { throw '未能获取 Serveo 公网地址。' }

    Write-Host ''
    Write-Host '============================================================' -ForegroundColor Cyan
    Write-Host ' ShareMovie 已启动（Serveo 首选）' -ForegroundColor Green
    Write-Host " 公网地址：$url" -ForegroundColor Yellow
    Write-Host ' 本地地址：http://localhost:3000'
    Write-Host ' 保持本窗口打开；关闭窗口或按 Ctrl+C 会同时关闭隧道和本地服务。' -ForegroundColor Cyan
    Write-Host '============================================================' -ForegroundColor Cyan
    Write-Host ''

    if (-not $NoBrowser) {
        try {
            Start-Process $url
            Write-Host '已在默认浏览器中打开公网地址。' -ForegroundColor Green
        } catch {
            Write-Host '自动打开浏览器失败，请手动复制上面的公网地址到浏览器。' -ForegroundColor Yellow
        }
    }

    while ($true) {
        Start-Sleep -Seconds 1
        if ($tunnel.HasExited) {
            $cleanLog = (Remove-Ansi (Read-SharedText -Path $tunnelLog)).Trim()
            throw "Serveo 隧道已断开。`n$cleanLog"
        }
        if ($server.HasExited) { throw "本地服务已退出（退出码 $($server.ExitCode)）。" }
    }
} catch {
    Write-Host ''
    Write-Host "[出错了] $($_.Exception.Message)" -ForegroundColor Red
    $exitCode = 1
} finally {
    Write-Host ''
    Write-Host '正在关闭 Serveo 隧道和本地服务...' -ForegroundColor Yellow
    if ($tunnel -and -not $tunnel.HasExited) {
        & "$env:SystemRoot\System32\taskkill.exe" /PID $tunnel.Id /T /F 2>$null | Out-Null
    }
    if ($server -and -not $server.HasExited) {
        try { & "$env:SystemRoot\System32\taskkill.exe" /PID $server.Id /T /F 2>$null | Out-Null } catch { }
    }
    Remove-TempFile -Path $blankFile
    Remove-TempFile -Path $runnerFile
    Remove-TempFile -Path $tunnelLog
    Write-Host '已停止。' -ForegroundColor Green
}

exit $exitCode
