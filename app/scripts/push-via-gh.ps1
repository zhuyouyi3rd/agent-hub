# Push to GitHub via the Git Data API.
# github.com:443 and SSH are blocked here, api.github.com works,
# so we assemble the commit remotely: blob -> tree -> commit -> ref.
#
# Every run is a full sync from the local workspace: every tracked file plus
# every untracked file not ignored by .gitignore is uploaded.
# Files that exist only on the remote are left alone.
#
# Keep this file pure ASCII: Windows PowerShell 5.1 reads BOM-less files as
# ANSI, so non-ASCII text here (even in comments) breaks parsing unless the
# file is saved as UTF-8 with BOM.
param(
  [string]$MessageFile = 'app\scripts\commit-msg.txt'
)

$ErrorActionPreference = 'Stop'
$OutputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
# repo root = parent of the folder containing this script (app\scripts)
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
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

Write-Host '[3/7] listing local files to sync'
# --cached: tracked files; --others --exclude-standard: untracked files that
# are not ignored. New files need no git add (the sandbox cannot write .git).
$files = @(& git -c core.quotepath=false ls-files --cached --others --exclude-standard | Sort-Object -Unique)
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
Write-Host 'note: this commit exists only on the remote. Before syncing locally,'
Write-Host '      git fetch first, or just run this script again (it always builds'
Write-Host '      on the remote head).'
