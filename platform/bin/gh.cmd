@echo off
rem GitHub CLI from this workspace (portable, not on PATH). Login is stored in state\gh, which Git ignores.
setlocal
for %%I in ("%~dp0..\..") do set "AGENTWS_ROOT=%%~fI"
if not defined AGENTWS_GH_VERSION set "AGENTWS_GH_VERSION=2.106.0"
set "GH_EXE=%AGENTWS_ROOT%\runtime\gh\%AGENTWS_GH_VERSION%\bin\gh.exe"
if not exist "%GH_EXE%" (
  echo [gh] missing %GH_EXE% 1>&2
  exit /b 9009
)
set "GH_CONFIG_DIR=%AGENTWS_ROOT%\state\gh"
if not exist "%GH_CONFIG_DIR%" mkdir "%GH_CONFIG_DIR%"
"%GH_EXE%" %*
exit /b %ERRORLEVEL%
