<#
.SYNOPSIS
  注册「迅雷转存更新」的独立定时任务（不依赖 DSH，DSH 关闭时也能在凌晨 1 点自动下载）。

.DESCRIPTION
  注册三个「任务计划程序」任务（当前用户、仅登录时运行、无需管理员）：
    XunleiUpdater-Daily   每天 01:00       run.mjs --scheduled   到点检测分享 → 有新文件就下载并解压
    XunleiUpdater-Logon   用户登录时        run.mjs --once        补跑：已过 01:00 且今天还没跑过才跑
    XunleiUpdater-Repair  每周六 02:00      run.mjs --repair      补做 1 点没跑成的检测 + 重试失败项

  任务动作直接执行 node.exe（不走 ShellExecute / Explorer），并且安装时会对插件目录
  执行 Unblock-File 清掉“来自网络”的标记（Zone.Identifier），所以不会弹出
  「打开文件 - 安全警告」。脚本与 DSH 插件共用 xunlei-data/state.json；DSH 插件
  正在运行（心跳 90 秒内）时脚本会自动跳过，交给插件处理，不会重复下载。

.PARAMETER NodePath
  node.exe 的完整路径；默认取 PATH 里的 node（当前机器为 D:\node.exe）。

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\standalone\install-autostart.ps1
#>
[CmdletBinding()]
param(
  [string]$NodePath = ''
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$pluginRoot = Split-Path -Parent $here
$runScript = Join-Path $here 'run.mjs'
if (-not (Test-Path -LiteralPath $runScript)) { throw "找不到 $runScript" }

if (-not $NodePath) {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { $NodePath = $cmd.Source }
}
if (-not $NodePath -or -not (Test-Path -LiteralPath $NodePath)) {
  throw '找不到 node.exe，请用 -NodePath 指定（例如 -NodePath D:\node.exe）'
}
$NodePath = (Resolve-Path -LiteralPath $NodePath).Path
$user = "$env:USERDOMAIN\$env:USERNAME"

# 清掉插件目录里所有文件的「来自网络」标记：以后手动双击其中的 exe/脚本也不会先弹安全警告。
Get-ChildItem -LiteralPath $pluginRoot -Recurse -File -ErrorAction SilentlyContinue | ForEach-Object {
  try { Unblock-File -LiteralPath $_.FullName -ErrorAction SilentlyContinue } catch { }
}

$settings = New-ScheduledTaskSettingsSet `
  -StartWhenAvailable `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Hours 4) `
  -RestartCount 2 `
  -RestartInterval (New-TimeSpan -Minutes 5) `
  -Compatibility Win8
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited

function Register-XunleiTask {
  param(
    [string]$Name,
    [string]$Arguments,
    [object]$Trigger,
    [string]$Description
  )
  $action = New-ScheduledTaskAction -Execute $NodePath -Argument ('"' + $runScript + '" ' + $Arguments) -WorkingDirectory $here
  Register-ScheduledTask -TaskName $Name -Action $action -Trigger $Trigger -Settings $settings -Principal $principal -Description $Description -Force | Out-Null
}

$daily = New-ScheduledTaskTrigger -Daily -At '01:00'
Register-XunleiTask -Name 'XunleiUpdater-Daily' -Arguments '--scheduled' -Trigger $daily `
  -Description '迅雷转存更新：每天 01:00 检查分享，有新文件就下载并解压到工作区 下载 文件夹（不依赖 DSH；DSH 插件在运行时自动跳过）'

$logon = New-ScheduledTaskTrigger -AtLogOn -User $user
Register-XunleiTask -Name 'XunleiUpdater-Logon' -Arguments '--once' -Trigger $logon `
  -Description '迅雷转存更新：登录后补跑凌晨 1 点的检测（已过 01:00 且今天还没跑过才跑；不依赖 DSH）'

$weekly = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Saturday -At '02:00'
Register-XunleiTask -Name 'XunleiUpdater-Repair' -Arguments '--repair' -Trigger $weekly `
  -Description '迅雷转存更新：每周六 02:00 补做 1 点没跑成的检测并重试失败项（不依赖 DSH）'

Write-Host ''
Write-Host "已注册（用户 $user，仅登录时运行，无需管理员）。node: $NodePath"
Write-Host "脚本: $runScript"
Write-Host '已对插件目录执行 Unblock-File（清掉网络来源的“安全警告”标记）'
Write-Host ''
Get-ScheduledTask -TaskName 'XunleiUpdater-*' | Sort-Object TaskName | ForEach-Object {
  $info = $_ | Get-ScheduledTaskInfo
  $next = if ($info.NextRunTime) { $info.NextRunTime.ToString('yyyy-MM-dd HH:mm:ss') } else { '-' }
  "{0,-22} 状态={1,-8} 下次运行={2}" -f $_.TaskName, $_.State, $next
}
Write-Host ''
Write-Host '日志：xunlei-data\standalone.log；卸载：standalone\uninstall-autostart.ps1'
