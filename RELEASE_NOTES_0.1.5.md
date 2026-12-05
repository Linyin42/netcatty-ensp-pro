# Netcatty eNSP Pro 0.1.5

在 Netcatty 里直连 eNSP Pro 设备控制台，并把沙箱设备批量导入成主机。

## 功能

- eNSP Pro 设备控制台连接（SockJS / STOMP，不需要 Telnet/TCP 端口）
- 从 Vault 导入所有沙箱设备，按 `eNSP Pro/<沙箱名>` 分组
- 终端标题显示 `<沙箱名> / <设备名>`
- 可选“记住此设备”：在设备选择框中勾选后，下次打开同一主机直接连接，不再选择；默认关闭
- 命令面板：`eNSP Pro: 选择设备并查看主机配置`、`eNSP Pro: 清除记住的设备`

## 安装

Netcatty → **Settings → Plugins → Install from GitHub**，输入：

```text
Linyin42/netcatty-ensp-pro
```

或下载本 Release 的 `.ncpkg`，用 **Import** 导入。

需要以 `NETCATTY_PLUGIN_DEV=1` 启动 Netcatty（插件使用 Node 高级运行时）。

## 重要：Netcatty 1.2.0 / 1.2.1 输入 bug

官方 1.2.0 / 1.2.1 的插件宿主存在输入流 transfer list bug，输入任意字符都会导致：

```text
Port at index 0 is not a valid port
```

需要升级到包含修复的 Netcatty，或按照仓库中的
[PATCH-NETCATTY.md](https://github.com/Linyin42/netcatty-ensp-pro/blob/main/PATCH-NETCATTY.md)
给已安装版本打补丁。自动更新会覆盖补丁，建议关闭自动更新。

## 校验

- 插件 ID：`com.linyin.ensp-pro`
- 版本：`0.1.5`
- SHA-256：`58b48c5ecbe6a37a291054abfdb389d9069c0b20dc7aa508d3d87d00bafb6bf8`
- 许可：GPL-3.0-or-later
