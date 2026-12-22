@echo off
cd /d "%~dp0"
node --experimental-strip-types admin\server.ts
