# 青史 Agent 安装入口（Windows / PowerShell）。
#
# 这一层只做一件事：确保这台机器上有能用的 Node，然后把活交给 scripts/install.mjs。
# 真正的安装逻辑（克隆、装依赖、写客户端配置、自检）都在 install.mjs 里，
# 这样 Windows / macOS / Linux 走的是同一份代码，不用维护三套。
#
# 用法（在解压/克隆出来的目录里执行）：
#   powershell -ExecutionPolicy Bypass -File scripts\install.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\install.ps1 --dry-run
#   powershell -ExecutionPolicy Bypass -File scripts\install.ps1 --dir D:\qingshi
#
# 参数会原样传给 install.mjs（--dir / --client / --no-clients / --version / --dsh 等）。

# 中文输出不乱码：切代码页 + 把输出编码设成 UTF-8
try {
    chcp 65001 > $null
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()
    $OutputEncoding = [System.Text.UTF8Encoding]::new()
} catch { }

$ErrorActionPreference = 'Stop'
$script = Join-Path $PSScriptRoot 'install.mjs'
$MinMajor = 22
$MinMinor = 4

if (-not (Test-Path $script)) {
    Write-Host "找不到 $script —— 请确认这个脚本在 scripts 目录里。" -ForegroundColor Red
    exit 1
}

function Get-NodeInfo {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $cmd) { return $null }
    try {
        $text = (& node -v) 2>$null
    } catch {
        return $null
    }
    if (-not $text) { return $null }
    $clean = $text.Trim().TrimStart('v')
    $parts = $clean.Split('.')
    if ($parts.Length -lt 2) { return $null }
    return [pscustomobject]@{
        Path  = $cmd.Source
        Text  = $clean
        Major = [int]$parts[0]
        Minor = [int]$parts[1]
    }
}

function Test-NodeOk($info) {
    if (-not $info) { return $false }
    return ($info.Major -gt $MinMajor) -or (($info.Major -eq $MinMajor) -and ($info.Minor -ge $MinMinor))
}

# PATH 里可能有旧版 Node，所以「找到 node」和「找到够新的 node」分开判断
$node = Get-NodeInfo
if (-not (Test-NodeOk $node)) {
    if ($node) {
        Write-Host "当前 Node 是 v$($node.Text)，青史插件要求 >= $MinMajor.$MinMinor。" -ForegroundColor Yellow
    } else {
        Write-Host "这台电脑上没有找到 Node.js。" -ForegroundColor Yellow
    }
    Write-Host ""

    $winget = Get-Command winget -ErrorAction SilentlyContinue
    if ($winget) {
        Write-Host "用 winget 安装 Node.js LTS（会弹出系统安装窗口，可能需要你点一下确认）……"
        try {
            & winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
        } catch {
            Write-Host "winget 安装失败：$($_.Exception.Message)" -ForegroundColor Red
        }
        # 新装的 Node 不会自动进当前这个窗口的 PATH，从注册表重新读一次
        $env:Path = [System.Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' +
                    [System.Environment]::GetEnvironmentVariable('Path', 'User')
        $node = Get-NodeInfo
    }

    if (-not (Test-NodeOk $node)) {
        Write-Host ""
        Write-Host "还需要手动装一次 Node.js：" -ForegroundColor Yellow
        Write-Host "  1. 打开 https://nodejs.org/ 下载 LTS（要 >= $MinMajor.$MinMinor）"
        Write-Host "  2. 安装时保持默认选项（会自动加进 PATH）"
        Write-Host "  3. 关掉这个窗口，重新运行本脚本"
        exit 1
    }
    Write-Host "Node 已就绪：v$($node.Text)" -ForegroundColor Green
}

# 交给 install.mjs，参数原样透传
& node $script @args
exit $LASTEXITCODE
