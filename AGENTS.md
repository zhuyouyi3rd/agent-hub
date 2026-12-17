# 项目协作约定

## 铁律：每次迭代必须推送一次仓库

每完成一次项目迭代，就**立即**推送到远端 `main`（`https://github.com/zhuyouyi3rd/agent-hub`），不许等、不许攒。

一次「迭代」指一个可交付的改动单元：新功能、缺陷修复、重构、文档/配置变更都算一次。几次改动攒在一起只推一次，不符合要求。

迭代完成的标准：

1. 改动已落地到工作区文件；
2. 已做最低限度的自验（对应功能的验证脚本通过，或手工确认）；
3. 远端 `main` 上出现了包含本次改动的提交。

推送成功之前，这次迭代不算结束。

## 怎么推

本机环境中 `github.com:443` 与 SSH 被阻断，但 `api.github.com` 可用，所以推送走 Git Data API。现成的脚本是 `app/scripts/push-via-gh.ps1`。

### 步骤

1. **写提交信息**：把本次迭代的说明写进 `app/scripts/commit-msg.txt`（UTF-8 编码），不要沿用上一条。

   格式与 `git log` 一致，第一行是摘要，空行后可写细节：

   ```
   feat(canvas): 子流程支持多层嵌套

   - 入口/出口定义
   - 递归引用保护
   ```

   摘要用 `<type>(<scope>): <中文描述>`，`type` 取 `feat` / `fix` / `refactor` / `chore` / `docs`。

2. **确认会入库的文件**：脚本用 `git ls-files --cached --others --exclude-standard` 列出「已跟踪 + 未跟踪但未被忽略」的文件，直接读工作区内容全量上传。`node_modules/`、`dist/`、`release/`、`shots/`、`output/`、`probe/`、图片、`config.json`、`.env`、`*.bak` 等已被 `.gitignore` 排除，不会入库，也不该入库。

   新增文件不用先 `git add`，会被自动包含；从本地删掉的文件不会从远端删除。上传前用 `git status --short` 确认没有多出来的杂文件。

3. **执行推送**：

   ```powershell
   powershell -ExecutionPolicy Bypass -File app\scripts\push-via-gh.ps1
   ```

   脚本会：读取远端 `main` 当前 HEAD → 上传本地所有待同步文件 → 建 tree → 建 commit → 更新远端 `main` 引用。它总是以远端最新提交为父提交，所以本地 HEAD 落后也没关系。

4. **确认结果**：输出末尾应出现：

   ```
   done: refs/heads/main -> <提交 sha>
   repo: https://github.com/zhuyouyi3rd/agent-hub
   ```

   出现 `nothing changed, stop.` 说明工作区跟远端一致，没有可推的改动——检查是不是忘了保存文件，或改动全在被忽略的目录里。也可用 `gh api /repos/zhuyouyi3rd/agent-hub/commits/main` 查看远端最新提交。

### 推送之后

API 创建的提交只存在于远端，本地 `main` 会落后。需要把本地也同步回来时（要求网络能访问 github.com 且沙箱允许写 `.git`）：

```powershell
git fetch origin main
git reset --hard origin/main
```

同步不了就继续按上面的流程推下一次——脚本以远端 HEAD 为基准，不依赖本地 HEAD 领先。

> **已知环境限制**：在当前 DSH 沙箱（workspace-write）里，本仓库的 `.git` 目录不可写，`git add` / `git commit` / `git fetch` 会报 `Permission denied`（无法创建 `index.lock`）。这不是仓库故障。推送脚本直接读工作区文件、以远端 HEAD 为基准，不依赖对 `.git` 的写入，照常按上面的流程推即可；不要为此改用 `git push`，也不要尝试提权或改 `.git` 的权限。

### 网络正常且 `.git` 可写时

当环境能直接访问 github.com、沙箱也允许写 `.git` 时，也可以走常规流程，前提是本地不落后远端：

```powershell
git add -A
git commit -m "feat(xxx): 改动说明"
git push origin main
```

## 禁止事项

- **不得跳过迭代推送**，也不得把多次迭代合并成一次推送。
- **不得把密钥和运行产物推上仓库**：`config.json`、`.env`、`*.bak`、`backup/`、`release/`、截图输出等一律不入库；`.gitignore` 的改动要慎重。上传前用 `git status --short` 过一眼。
- **不得强推**（`--force` / force ref update），远端是唯一的协作历史。
- **不要使用 `app/scripts/push-via-api.js`**：它把基线 `BASE_SHA` 写死在第一个提交上，已作废，只用 `push-via-gh.ps1`。
- **`push-via-gh.ps1` 保持纯 ASCII**：PowerShell 5.1 会把无 BOM 的 UTF-8 当 ANSI 读，脚本里出现中文（包括注释）会直接解析失败。需要加说明就写英文注释；改完用上面的命令实测一次，不要再补 BOM 的老路。
- 提交信息不要写「update」「fix bug」这类空话；写清这次迭代改了什么。

## 每次迭代的检查清单

- [ ] 改动已落盘并自验
- [ ] `app/scripts/commit-msg.txt` 已更新为本次迭代的说明
- [ ] `git status --short` 里没有不该入库的文件
- [ ] 已运行 `push-via-gh.ps1`
- [ ] 输出包含 `done: refs/heads/main -> ...`
- [ ] 本次迭代结束
