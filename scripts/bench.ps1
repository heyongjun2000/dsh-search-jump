# 本机实测：搜索接口耗时。用法：
#   .\scripts\bench.ps1 -Port 3222
#   .\scripts\bench.ps1 -Port 3222 -Query 矩阵,二手
param(
  [Parameter(Mandatory = $true)][int]$Port,
  [string[]]$Query = @('矩阵', '二手'),
  [string]$Scope = 'dialog'
)

$base = "http://127.0.0.1:$Port"

try {
  $health = (Invoke-WebRequest "$base/search-jump/api/health" -UseBasicParsing -TimeoutSec 10).Content | ConvertFrom-Json
  Write-Output ("插件版本 {0} · 默认视图 {1}" -f $health.version, $health.defaultView)
} catch {
  Write-Output "无法连接 $base（端口对吗？插件启用了吗？）"
  exit 1
}

foreach ($q in $Query) {
  foreach ($round in 1, 2) {
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $body = (Invoke-WebRequest "$base/search-jump/api/search?q=$([uri]::EscapeDataString($q))&scope=$Scope" `
        -UseBasicParsing -TimeoutSec 180).Content | ConvertFrom-Json
    $sw.Stop()
    $label = if ($round -eq 1) { '冷' } else { '暖' }
    Write-Output ("{0} {1,-6} {2,7:N0} ms   命中 {3,4}   扫描会话 {4}" -f `
        $label, $q, $sw.Elapsed.TotalMilliseconds, $body.total, $body.scannedSessionsTotal)
  }
}

Write-Output ''
Write-Output '说明：冷 = 该查询首次（需要读日志复核正文），暖 = 紧接着再搜一次（命中缓存）。'
