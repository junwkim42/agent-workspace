@echo off
rem Gateway runner for the logon scheduled task.
rem Runs `openclaw gateway run` (foreground) through openclaw.cmd so it uses the same paths as interactive use.
rem If the gateway exits (crash, data drive not mounted yet, port busy), wait 30 s and start again.
setlocal
for %%I in ("%~dp0..\..") do set "AGENTWS_ROOT=%%~fI"
set "LOGDIR=%AGENTWS_ROOT%\logs\gateway"
set "LOG=%LOGDIR%\gateway-stdout.log"
:loop
if not exist "%LOGDIR%" mkdir "%LOGDIR%" 2>nul
if exist "%LOGDIR%" (
  >>"%LOG%" echo [%date% %time%] gateway-run: starting
  call "%~dp0openclaw.cmd" gateway run >>"%LOG%" 2>&1
  >>"%LOG%" echo [%date% %time%] gateway-run: exited with code %ERRORLEVEL%, restarting in 30 s
)
timeout /t 30 /nobreak >nul
goto loop
