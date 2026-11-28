# AgentWorkspace A2 점검: 로그인 후 게이트웨이가 자동으로 떴는지, 두 모델이 게이트웨이를 거쳐 응답하는지 확인한다.
# 사용: pwsh -File platform\scripts\check-gateway.ps1 [-SkipModels]
# 결과는 화면과 logs\checks\gateway-<시각>.log에 남는다. 비밀 값은 출력하지 않는다.
param([switch]$SkipModels)

$ErrorActionPreference = 'Continue'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$oc = "$root\platform\bin\openclaw.cmd"
$logDir = "$root\logs\checks"; New-Item -ItemType Directory -Force $logDir | Out-Null
$log = Join-Path $logDir ("gateway-{0:yyyyMMdd-HHmmss}.log" -f (Get-Date))
$results = @()
function Add-Result($name, $ok, $detail = '') {
  $script:results += [pscustomobject]@{ Check = $name; Result = $(if ($ok) { 'PASS' } else { 'FAIL' }); Detail = $detail }
}

# 1. 로그인 후 경과 시간과 예약 작업
$boot = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime
$task = Get-ScheduledTask -TaskPath '\AgentWorkspace\' -TaskName 'OpenClaw Gateway' -ErrorAction SilentlyContinue
$info = if ($task) { $task | Get-ScheduledTaskInfo } else { $null }
Add-Result '예약 작업 등록' ([bool]$task) $(if ($task) { "state=$($task.State)" } else { 'missing' })
Add-Result '부팅 후 예약 작업 실행' ($info -and $info.LastRunTime -gt $boot) "boot=$boot lastRun=$($info.LastRunTime) result=$($info.LastTaskResult)"

# 2. 포트·프로세스
$listen = Get-NetTCPConnection -LocalPort 18789 -State Listen -ErrorAction SilentlyContinue
Add-Result '127.0.0.1:18789 대기' ($listen -and ($listen.LocalAddress | Where-Object { $_ -ne '127.0.0.1' }).Count -eq 0) (($listen.LocalAddress | Sort-Object -Unique) -join ',')
if ($listen) {
  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($listen[0].OwningProcess)"
  Add-Result 'Node 24.22.3로 실행' ($p.ExecutablePath -like '*\node\24.22.3\node.exe') $p.ExecutablePath
}

# 3. 게이트웨이 상태
Push-Location $env:USERPROFILE
$status = cmd /c "$oc gateway status" 2>&1 | Out-String
Add-Result '게이트웨이 연결 점검' ($status -match 'Connectivity check: ok') (($status -split "`n" | Select-String 'Connectivity check|Gateway version') -join ' / ').Trim()
Add-Result 'C 기본 상태 폴더 없음' (-not (Test-Path "$env:USERPROFILE\.openclaw"))

# 4. 모델 응답 (게이트웨이 경유, 각 1회 + 실패 시 1회 재시도)
if (-not $SkipModels) {
  $msg = Join-Path $env:TEMP 'agentws-gw-check-msg.txt'
  'Gateway check. Reply with exactly one line: OK, then the name of the model you are.' | Set-Content $msg -Encoding utf8
  foreach ($m in 'anthropic/claude-opus-5-5', 'openai/gpt-6.2-sol') {
    $ok = $false; $detail = ''
    foreach ($try in 1, 2) {
      $sw = [Diagnostics.Stopwatch]::StartNew()
      $out = cmd /c "$oc agent --agent main --model $m --session-id gwcheck-$([guid]::NewGuid().ToString('N').Substring(0,8)) --timeout 300 --thinking low --json --message-file $msg" 2>&1 | Out-String
      $sw.Stop()
      $text = [regex]::Match($out, '"finalAssistantVisibleText":\s*"([^"]*)"').Groups[1].Value
      if ($text -match '^OK') { $ok = $true; $detail = "try=$try $([int]$sw.Elapsed.TotalSeconds)s: $text"; break }
      $detail = "try=$try failed: " + ([regex]::Match($out, '"message":\s*"([^"]{0,160})').Groups[1].Value)
    }
    Add-Result "모델 응답 $m" $ok $detail
  }
  Remove-Item $msg -ErrorAction SilentlyContinue
}
Pop-Location

$results | Format-Table -AutoSize -Wrap | Out-String -Width 200 | Tee-Object -FilePath $log
$failed = ($results | Where-Object Result -eq 'FAIL').Count
"$($results.Count - $failed)/$($results.Count) 통과 · 기록: $log"
exit $failed
