# Netcatty eNSP Pro 插件

把 eNSP Pro 设备控制台接进 Netcatty：在 Netcatty 里直接打开 eNSP 沙箱设备，像本地终端一样敲命令。插件同时提供一个导入器，可以把 eNSP Pro 里的所有沙箱设备一次性导入成 Netcatty 主机。

> 版本 `0.1.5` · GPL-3.0-or-later · Netcatty 插件平台目前仍是实验功能。

## 从 GitHub 安装

Netcatty → **Settings → Plugins → Install from GitHub**，输入：

```text
Linyin42/netcatty-ensp-pro
```

也可以直接下载 Release 里的 `.ncpkg`，用 **Import** 导入。

> 需要以 `NETCATTY_PLUGIN_DEV=1` 启动 Netcatty，因为本插件使用 Node 高级运行时。
> Netcatty 1.2.0/1.2.1 的宿主存在输入流转发 bug（`Port at index 0 is not a valid port`），表现为一敲键盘连接就断开。升级到包含该修复的 Netcatty 版本，或参考 [PATCH-NETCATTY.md](./PATCH-NETCATTY.md) 给已安装版本打补丁。

## 功能

- **eNSP Pro 连接 Provider**：通过 eNSP Pro 的 SockJS/STOMP 控制台中继连接设备，不需要 Telnet/TCP 端口。
- **设备导入器**：登录配置的 eNSP Pro 平台，读取所有沙箱和设备，生成 Netcatty 主机草稿（分组为 `eNSP Pro/<沙箱名>`）。
- **终端标题**：连接后通过 OSC 0 把 `<沙箱名> / <设备名>` 写到终端标题，左上角标签/面板标题会显示当前设备。
- **可选记住设备**：在设备选择框中把第一项“☐ 记住此设备，下次直接连接”勾选后再选设备，下次打开同一个主机时会直接连接该设备，不再弹出选择框。默认不记住；只对当前主机生效。可用 `eNSP Pro: 清除记住的设备` 清除。
- **设备选择命令**：`eNSP Pro: 选择设备并查看主机配置`，用于手动创建单台主机。
- **自动处理**：首次连接自动按 Enter、检测到 VRP 分页提示时自动执行 `screen-length 0 temporary`；可选设备密码自动应答。

## 环境要求

- Netcatty 1.2.0 或更高版本。
- 插件平台目前是实验功能，需要以 `NETCATTY_PLUGIN_DEV=1` 启动 Netcatty。
- eNSP Pro 平台地址可达。直连通常是 `https://192.168.2.136:8443`；如果使用仓库里的本地 TLS 代理，则是 `https://ensp.local:9443`。
- 平台使用自签名证书也可以；插件只在连接 eNSP Pro 时关闭证书校验。

## 构建

```powershell
cd D:\github_ku\netcatty-ensp-pro
node build.mjs
node D:\github_ku\Netcatty\packages\plugin-cli\dist\cli.js pack .package --out .\com.linyin.ensp-pro-0.1.5.ncpkg
```

构建依赖 `D:\github_ku\Netcatty\node_modules\esbuild` 和 `packages/plugin-cli`。如果 Netcatty 仓库在别的位置，设置 `NETCATTY_REPO`：

```powershell
$env:NETCATTY_REPO = "D:\path\to\Netcatty"
node build.mjs
```

## 安装

### 当前状态

本机已经安装到当前用户配置：

- 插件 ID：`com.linyin.ensp-pro`
- 版本：`0.1.5`
- 安装位置：`%APPDATA%\netcatty\plugins\packages\com.linyin.ensp-pro\0.1.5`
- 用户环境变量：`NETCATTY_PLUGIN_DEV=1`

**重启 Netcatty 后生效**：关闭所有 Netcatty 窗口（包括托盘里的 Netcatty），再从开始菜单或本目录的 `启动 Netcatty（插件模式）.cmd` 打开。

### 方式 A：从 Netcatty 插件管理器导入

1. 关闭正在运行的 Netcatty。
2. 运行本目录的 `启动 Netcatty（插件模式）.cmd`，或者先设置环境变量再启动：

   ```powershell
   $env:NETCATTY_PLUGIN_DEV = "1"
   & "C:\Program Files\Netcatty\Netcatty.exe"
   ```

3. 打开 **Settings → Plugins → Import**，选择 `com.linyin.ensp-pro-0.1.5.ncpkg`。
4. 启用插件。

### 方式 B：开发者直接写入用户配置

`install_to_profile.py` 可以把一个已经安装好的插件版本复制到另一个 Netcatty 用户配置，并写入插件数据库记录。它主要用于开发机上的迁移/恢复：

```powershell
python .\install_to_profile.py `
  --source-profile "$env:LOCALAPPDATA\..\Local\Temp\some-profile" `
  --target-profile "$env:APPDATA\netcatty"
```

运行前请关闭 Netcatty，并先备份目标配置。

## 使用

### 1. 配置 eNSP Pro 平台

Settings → Plugins → eNSP Pro 设备直连 → 设置：

| 设置 | 说明 |
|---|---|
| eNSP Pro 地址 | `192.168.2.136` 或完整 URL |
| eNSP Pro 端口 | 直连 `8443`，本地 TLS 代理 `9443` |
| 设备密码 | 可选。填了会在出现 password 提示时自动输入 |
| 导入分组前缀 | 默认 `eNSP Pro` |

### 2. 导入设备

1. 打开 Vault（主机库）→ **Import**。
2. 在插件导入器里选择 **eNSP Pro 设备**。
3. 选择任意一个文件作为导入令牌（例如本目录的 `eNSP-导入令牌.txt`）。导入器不使用文件内容，平台地址来自插件设置。
4. 预览会列出所有沙箱设备，确认导入即可。
5. 每台设备会生成一个 `plugin:com.linyin.ensp-pro.connection` 协议的主机，按沙箱分组。

### 3. 打开设备

连接成功后插件会发送 OSC 0 标题，显示 `<沙箱名> / <设备名>`。如果标签页仍显示主机名，请在 **Settings → Terminal → 动态标签页标题** 选择 **全部会话**。

如果主机配置里没有固定 `sandboxId`/`nodeId`，打开时会弹出设备选择框。需要下次自动连接同一台设备时，先选择第一项：

```text
☐ 记住此设备，下次直接连接
```

再选择设备并继续。勾选只对当前主机生效，默认不记住；下次打开会直接连接该设备。需要重新选择时，在命令面板运行 `eNSP Pro: 清除记住的设备`。


在 Vault 里双击导入的主机，或者在终端里选择该主机。Netcatty 会：

1. 登录 eNSP Pro 平台。
2. 打开对应设备的 SockJS/STOMP 控制台。
3. 把设备输出送进 Netcatty 终端。
4. 自动发送首次 Enter；如果配置了设备密码，自动应答密码提示。

### 手动创建单台主机

1. 新建/编辑一个主机。
2. 在 **Plugin connection** 区域选择 `eNSP Pro 设备控制台`。
3. 配置 JSON 可以只写平台地址：

   ```json
   {"host":"192.168.2.136","port":8443}
   ```

   打开主机会弹出设备选择框。也可以写完整配置：

   ```json
   {"host":"192.168.2.136","port":8443,"sandboxId":1,"nodeId":3,"password":""}
   ```

## 已知限制

- 插件平台是 Netcatty 的实验功能，官方界面可能随版本变化；升级 Netcatty 后需要重新确认插件兼容性。
- eNSP Pro 设备控制台不是 SSH，SFTP、端口转发、文件传输等功能不适用于这些主机。
- 设备密码会保存在主机的插件配置中（明文）。如果不想保存，留空，连接后手动在终端输入。
- 插件运行在 Netcatty 的高级 Node 运行时中，拥有本机网络访问能力。只安装可信插件。
- 在 Windows 上，Netcatty 的插件运行时环境缺少 `SystemRoot`，会导致 Node socket 连接全部失败。本插件在启动时补上 `SystemRoot/windir` 作为兼容处理。
- **Netcatty 1.2.0/1.2.1 的宿主 bug**：`electron/plugins/utilityPluginRuntime.cjs` 把 `ArrayBuffer` 放进 `UtilityProcess.postMessage` 的 transfer list，导致每次终端输入都报 `Port at index 0 is not a valid port`，连接随即关闭。本机安装时已修补 `C:\Program Files\Netcatty\resources\app.asar`，并关闭了自动更新，避免补丁被覆盖。手动升级 Netcatty 后需要重新应用同样的补丁，或等待上游修复。

## 开发与验证

- `test-harness.mjs`：直接调用 Provider 的离线/真实平台冒烟测试。
- `cdp-final.cjs`：通过已安装 Netcatty 的 CDP 端口安装插件、启动真实连接并读取终端输出。需要以 `--remote-debugging-port=9333` 启动 Netcatty。
- `cdp-invoke.cjs`：通过 CDP 调用 `validateConfiguration`/`probe`。

## 许可

GPL-3.0-or-later。插件包含的 eNSP Pro SockJS/STOMP 客户端逻辑派生自 Netcatty 的 GPL-3.0 实现。




