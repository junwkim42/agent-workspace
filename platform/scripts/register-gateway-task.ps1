# AgentWorkspace: register, restart or remove the OpenClaw gateway logon task for the current user.
# OpenClaw's own `gateway install` refuses non-default state dirs, and this workspace keeps state on
# the data drive, so the task runs `openclaw gateway run` through platform\bin\gateway-run.cmd instead.
#   Register:  pwsh -File register-gateway-task.ps1
#   Restart:   pwsh -File register-gateway-task.ps1 -Restart   (after editing platform\bin\*.cmd)
#   Stop:      pwsh -File register-gateway-task.ps1 -Stop      (offline-only OpenClaw commands; start again with -Restart)
#   Remove:    pwsh -File register-gateway-task.ps1 -Remove
param([switch]$Remove, [switch]$Restart, [switch]$Stop)

$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$Runner = Join-Path $Root 'platform\bin\gateway-run.cmd'
$TaskPath = '\AgentWorkspace\'
$TaskName = 'OpenClaw Gateway'
$User = "$env:USERDOMAIN\$env:USERNAME"

# Ending the task stops only conhost; the restart loop (cmd) and the gateway (node) keep running.
function Stop-Gateway {
  Stop-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -ErrorAction SilentlyContinue
  Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" | Where-Object CommandLine -like '*gateway-run.cmd*' |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object CommandLine -like '*openclaw.mjs*gateway run*' |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

if ($Remove) {
  Stop-Gateway
  Unregister-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -Confirm:$false
  "removed $TaskPath$TaskName"
  return
}
if ($Stop) {
  Stop-Gateway
  "stopped $TaskPath$TaskName (it starts again at next logon, or with -Restart)"
  return
}
if ($Restart) {
  Stop-Gateway
  Start-Sleep -Seconds 2
  Start-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName
  "restarted $TaskPath$TaskName"
  return
}

# conhost --headless: no console window on the desktop.
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" `
  -Argument "--headless cmd.exe /d /c `"$Runner`"" `
  -WorkingDirectory $Root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $User
$trigger.Delay = 'PT20S'
# Interactive logon: runs in the user's desktop session after Windows logon. Needed later for the
# A5 path-2 desktop-app fallback, and keeps the user's credential store available to Claude Code.
$principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -StartWhenAvailable `
  -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -Action $action -Trigger $trigger `
  -Principal $principal -Settings $settings `
  -Description "AgentWorkspace: OpenClaw gateway. Managed by $PSCommandPath" `
  -Force | Select-Object TaskPath, TaskName, State
