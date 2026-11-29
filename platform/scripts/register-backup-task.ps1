# Register (or remove) the daily backup task: snapshot + copy to an independent location + verify + retention.
#   Register: pwsh -File register-backup-task.ps1 -Destination X:\AgentWorkspace_BACKUP\snapshots [-At 03:30] [-KeepLocal 7] [-KeepRemote 30]
#   Remove:   pwsh -File register-backup-task.ps1 -Remove
# Runs as the current user (interactive logon, normal privileges). If the PC is off at the scheduled time, it runs
# at the next opportunity. Each run appends one line to logs\backup\backup.log (OK or FAIL with the reason).
param([string]$Destination, [string]$At = '03:30', [int]$KeepLocal = 7, [int]$KeepRemote = 30, [switch]$Remove)

$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$TaskPath = '\AgentWorkspace\'
$TaskName = 'Daily Backup'
$User = "$env:USERDOMAIN\$env:USERNAME"

if ($Remove) {
  Unregister-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -Confirm:$false
  "removed $TaskPath$TaskName"
  return
}
if (-not $Destination) { throw 'Destination is required, e.g. -Destination X:\AgentWorkspace_BACKUP\snapshots' }
if (-not (Test-Path $Destination)) { throw "Destination not found: $Destination" }

$node24 = Join-Path $Root 'platform\bin\node24.cmd'
$backup = Join-Path $Root 'platform\scripts\backup.mjs'
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" `
  -Argument "--headless cmd.exe /d /c `"`"$node24`" `"$backup`" run --to `"$Destination`" --keep-local $KeepLocal --keep-remote $KeepRemote`"" `
  -WorkingDirectory $Root
$trigger = New-ScheduledTaskTrigger -Daily -At $At
$principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit (New-TimeSpan -Hours 1) -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
  -Description "AgentWorkspace: daily snapshot copied to $Destination and verified. Managed by $PSCommandPath" -Force |
  Select-Object TaskPath, TaskName, State
