@echo off
rem AgentWorkspace dashboard shortcut target.
rem Starts the logon gateway task if the port is not listening yet, waits up to 120 s, then opens the
rem Control UI with the current token (openclaw dashboard). No --yes: never installs a service.
setlocal
netstat -ano -p tcp | findstr /r /c:"127.0.0.1:18789 .*LISTENING" >nul
if errorlevel 1 (
  schtasks /run /tn "\AgentWorkspace\OpenClaw Gateway" >nul 2>&1
  for /l %%i in (1,1,24) do (
    timeout /t 5 /nobreak >nul
    netstat -ano -p tcp | findstr /r /c:"127.0.0.1:18789 .*LISTENING" >nul && goto ready
  )
  echo [dashboard] gateway did not start within 120 s. See %~dp0..\..\logs\gateway\gateway-stdout.log 1>&2
  exit /b 1
)
:ready
call "%~dp0openclaw.cmd" dashboard
exit /b %ERRORLEVEL%
