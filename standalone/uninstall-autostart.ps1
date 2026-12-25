<#
.SYNOPSIS
  移除「迅雷转存更新」注册的独立定时任务（XunleiUpdater-*）。
  卸载后凌晨 1 点的自动下载只剩 DSH 插件自己的定时器（DSH 关闭时不运行）。
#>
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$names = @('XunleiUpdater-Daily', 'XunleiUpdater-Logon', 'XunleiUpdater-Repair')
$removed = 0
foreach ($name in $names) {
  $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
  if ($task) {
    Unregister-ScheduledTask -TaskName $name -Confirm:$false
    Write-Host "已移除: $name"
    $removed++
  } else {
    Write-Host "未找到（跳过）: $name"
  }
}
Write-Host ''
Write-Host "完成，共移除 $removed 个任务。"
