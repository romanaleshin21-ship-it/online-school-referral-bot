$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$node = (Get-Command node -ErrorAction Stop).Source
function Read-Token([string]$label) {
    $secure = Read-Host $label -AsSecureString
    $token = [System.Net.NetworkCredential]::new('', $secure).Password
    if ($token -cnotmatch '^\d+:[A-Za-z0-9_-]+$') { throw 'Неверный формат токена BotFather.' }
    return $token
}
$env:PARTNER_BOT_TOKEN = Read-Token 'Токен бота для мажордомов'
$env:ADMIN_BOT_TOKEN = Read-Token 'Токен бота управления'
$env:BOT_DB = Join-Path $PSScriptRoot 'data.sqlite'
$env:OWNER_CODE = & $node ./bot.mjs --owner-code
Write-Host "В боте управления отправьте /claim $env:OWNER_CODE"
try {
    & $node ./bot.mjs
} finally {
    Remove-Item Env:PARTNER_BOT_TOKEN, Env:ADMIN_BOT_TOKEN, Env:OWNER_CODE -ErrorAction SilentlyContinue
}
