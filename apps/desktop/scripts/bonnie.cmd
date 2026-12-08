@echo off
setlocal
set ELECTRON_RUN_AS_NODE=1
"%~dp0..\..\Bonnie.exe" "%~dp0bonnie.cjs" %*
