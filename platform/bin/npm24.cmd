@echo off
rem npm bundled with the pinned Node 24. Child scripts also see Node 24 first on PATH.
rem Cache stays inside this workspace. Install with --prefix; never -g.
setlocal
if not defined AGENTWS_NODE_VERSION set "AGENTWS_NODE_VERSION=24.22.3"
set "AGENTWS_NODE_DIR=%LOCALAPPDATA%\Volta\tools\image\node\%AGENTWS_NODE_VERSION%"
if not exist "%AGENTWS_NODE_DIR%\node.exe" (
  echo [npm24] missing: %AGENTWS_NODE_DIR%\node.exe  ^(run: volta fetch node@%AGENTWS_NODE_VERSION%^) 1>&2
  exit /b 9009
)
for %%I in ("%~dp0..\..") do set "npm_config_cache=%%~fI\runtime\npm-cache"
set "PATH=%AGENTWS_NODE_DIR%;%PATH%"
"%AGENTWS_NODE_DIR%\node.exe" "%AGENTWS_NODE_DIR%\node_modules\npm\bin\npm-cli.js" %*
exit /b %ERRORLEVEL%
