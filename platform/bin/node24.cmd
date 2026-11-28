@echo off
rem Run the pinned Node 24 by absolute path. Leaves the Volta default and global npm untouched.
setlocal
if not defined AGENTWS_NODE_VERSION set "AGENTWS_NODE_VERSION=24.22.3"
set "AGENTWS_NODE_DIR=%LOCALAPPDATA%\Volta\tools\image\node\%AGENTWS_NODE_VERSION%"
if not exist "%AGENTWS_NODE_DIR%\node.exe" (
  echo [node24] missing: %AGENTWS_NODE_DIR%\node.exe  ^(run: volta fetch node@%AGENTWS_NODE_VERSION%^) 1>&2
  exit /b 9009
)
set "PATH=%AGENTWS_NODE_DIR%;%PATH%"
"%AGENTWS_NODE_DIR%\node.exe" %*
exit /b %ERRORLEVEL%
