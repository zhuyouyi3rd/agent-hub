# Push to GitHub via Git Data API.
# github.com:443 and SSH are blocked here, api.github.com works,
# so we assemble the commit remotely: blob -> tree -> commit -> ref.
#
# 每次运行都是「以本地为准」的全量同步：本地跟踪的文件全部上传，
# 远端多出来的文件不会删（目前场景用不上）。
param(
  [string]$MessageFile = 'app\scripts\commit-msg.txt'
)

$ErrorActionPreference = 'Stop'
# 中文路径必须靠这两行，否则 PS 5.1 会按 ANSI 解码
$OutputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$root = 'D:\seasun\dsh工作区\Agent协作平台'
$owner = 'zhuyouyi3rd'
$repo = 'agent-hub'
$branch = 'main'
$utf8 = New-Object System.Text.UTF8Encoding($false)

Set-Location $root

Write-Host '[1/7] reading remote head'
$ref = (& gh api "/repos/$owner/$repo/git/ref/heads/$branch" | Out-String) | ConvertFrom-Json
$baseSha = $ref.object.sha
Write-Host "      remote: $($baseSha.Substring(0,7))"

Write-Host '[2/7] reading base tree'
$baseCommit = (& gh api "/repos/$owner/$repo/git/commits/$baseSha" | Out-String) | ConvertFrom-Json
$baseTree = $baseCommit.tree.sha

Write-Host '[3/7] listing local tracked files'
$files = @(& git -c core.quotepath=false ls-files)
Write-Host "      $($files.Count) files"

Write-Host '[4/7] uploading blobs'
$treeItems = @()
$i = 0
foreach ($f in $files) {
  $i++
  $full = Join-Path $root $f
  if (-not (Test-Path -LiteralPath $full)) { continue }
  $bytes = [System.IO.File]::ReadAllBytes($full)
  $body = @{ content = [Convert]::ToBase64String($bytes); encoding = 'base64' } | ConvertTo-Json -Compress
  $tmp = Join-Path $env:TEMP 'blob.json'
  [System.IO.File]::WriteAllText($tmp, $body, $utf8)
  $blob = (& gh api -X POST "/repos/$owner/$repo/git/blobs" --input $tmp | Out-String) | ConvertFrom-Json
  $treeItems += [pscustomobject]@{ path = ($f -replace '\\','/'); mode = '100644'; type = 'blob'; sha = $blob.sha }
  if ($i % 15 -eq 0 -or $i -eq $files.Count) { Write-Host "      $i/$($files.Count)" }
}

Write-Host '[5/7] creating tree'
$treeBody = @{ base_tree = $baseTree; tree = $treeItems } | ConvertTo-Json -Depth 6
$tmpTree = Join-Path $env:TEMP 'tree.json'
[System.IO.File]::WriteAllText($tmpTree, $treeBody, $utf8)
$newTree = ((& gh api -X POST "/repos/$owner/$repo/git/trees" --input $tmpTree | Out-String) | ConvertFrom-Json).sha
Write-Host "      tree: $($newTree.Substring(0,7))"

if ($newTree -eq $baseTree) {
  Write-Host 'nothing changed, stop.'
  exit 0
}

Write-Host '[6/7] creating commit'
if (-not (Test-Path -LiteralPath (Join-Path $root $MessageFile))) { throw "message file not found: $MessageFile" }
$msg = [System.IO.File]::ReadAllText((Join-Path $root $MessageFile), $utf8).Trim()
if (-not $msg) { throw 'commit message is empty' }
$commitBody = @{ message = $msg; tree = $newTree; parents = @($baseSha) } | ConvertTo-Json -Depth 5
$tmpCommit = Join-Path $env:TEMP 'commit.json'
[System.IO.File]::WriteAllText($tmpCommit, $commitBody, $utf8)
$newCommit = ((& gh api -X POST "/repos/$owner/$repo/git/commits" --input $tmpCommit | Out-String) | ConvertFrom-Json).sha
Write-Host "      commit: $($newCommit.Substring(0,7))"

Write-Host '[7/7] updating branch'
$refBody = @{ sha = $newCommit; force = $false } | ConvertTo-Json
$tmpRef = Join-Path $env:TEMP 'ref.json'
[System.IO.File]::WriteAllText($tmpRef, $refBody, $utf8)
$upd = ((& gh api -X PATCH "/repos/$owner/$repo/git/refs/heads/$branch" --input $tmpRef | Out-String) | ConvertFrom-Json)
Write-Host "      done: $($upd.ref) -> $($upd.object.sha.Substring(0,7))"
Write-Host ''
Write-Host "repo: https://github.com/$owner/$repo"
Write-Host ''
Write-Host 'note: 这个提交只存在于远端。本地下次同步前先 git fetch，'
Write-Host '      或者直接再跑一次本脚本（它会以远端为准继续往前推）。'