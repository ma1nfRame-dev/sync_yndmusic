# Сборка signaling-сервера в один .exe (Node SEA)
# Требуется: Node 20+, esbuild и postject (npm i -D esbuild postject)
# Результат: dist-server/sync-server.exe
#
# Использование:
#   powershell -ExecutionPolicy Bypass -File scripts\build-server.ps1

$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')

New-Item -ItemType Directory -Force -Path dist-server | Out-Null

Write-Host '[1/4] Бандлинг server.js (esbuild)...'
npx esbuild signaling-server/server.js --bundle --platform=node --format=cjs `
  --external:bufferutil --external:utf-8-validate `
  --outfile=dist-server/server-bundle.js

Write-Host '[2/4] SEA-конфиг и preparation blob...'
'{"main": "dist-server/server-bundle.js", "output": "dist-server/sea-prep.blob", "disableExperimentalSEAWarning": true}' |
  Out-File -Encoding ascii dist-server\sea-config.json
node --experimental-sea-config dist-server/sea-config.json

Write-Host '[3/4] Копирую node.exe -> sync-server.exe...'
Copy-Item (Join-Path (Split-Path (Get-Command node).Source) 'node.exe') dist-server\sync-server.exe -Force

Write-Host '[4/4] Инъекция blob (postject)...'
npx postject dist-server\sync-server.exe NODE_SEA_BLOB dist-server/sea-prep.blob `
  --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2

Write-Host ''
Write-Host "Готово: dist-server\sync-server.exe"
Write-Host 'Запуск: sync-server.exe  (или PORT=8080, TUNNEL=0 чтобы отключить туннель)'
