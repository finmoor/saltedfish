# 安装与运维指南

SaltedFish 由一个服务和 Chrome 扩展组成。Agent 通过 MCP 调用本机的服务，扩展连接服务，也可以同时连几台电脑上的。当前服务、npm 包和扩展版本均为 `0.3.43`。

## 系统要求

- Node.js 24 或更新版本。
- Windows、Linux 已验证安装与运行；macOS 未验证分发。
- Chrome，并允许用开发者模式加载扩展。扩展暂不上架 Chrome 应用商店：随服务安装，也可以从 [GitHub Releases](https://github.com/finmoor/saltedfish/releases) 下载。
- Agent 和 SaltedFish 服务必须在同一台电脑上。Chrome 扩展可以在其他电脑上连接服务。

## 安装

```sh
npm install -g saltedfish
saltedfish install
```

离线或 npm 仓库暂时装不上新版时（比如镜像还没同步），可以从 [GitHub Releases](https://github.com/finmoor/saltedfish/releases) 下载同一份 `saltedfish-<版本>.tgz`，见[离线 TGZ 安装](#离线-tgz-安装)。

`npm install` 只安装命令行，不启动后台服务，也不修改客户端配置。`saltedfish install` 创建独立运行快照、初始化并启动服务，输出扩展目录。在交互终端中，它会询问是否接入检测到的 Agent；支持的客户端见[支持的 Agent 客户端](supported-clients.md)。

可按需要跳过接入，或明确选择审批方式：

```sh
saltedfish install --no-connect
saltedfish connect --clients codex,opencode --keep-approvals
saltedfish connect --clients codex,opencode --trust-browser
```

自动化接入必须明确传入 `--trust-browser` 或 `--keep-approvals`。一次信任的权限范围见[一次信任](once-trust.md)。`--no-start` 安装后保持服务停止，不能同时自动接入客户端或开启开机启动。

## 首次连接浏览器

1. 运行 `saltedfish dashboard`，打开管理页。
2. 在“浏览器”页输入名称，为每个 Chrome 配置分别生成配对码。是否允许该浏览器直接打开已登录管理页，单独选择。
3. 在对应 Chrome 配置打开 `chrome://extensions`，开启开发者模式，选择“加载已解压的扩展程序”，按 Chrome 在哪台电脑选文件夹：
   - Chrome 和服务在同一台电脑上：选安装命令输出的扩展目录。服务升级时它跟着更新，Windows 上从扩展“打开管理页”也能直接进。
   - Chrome 在别的电脑上：在管理页“浏览器”里下载扩展 ZIP（带着这个服务的地址），或从 GitHub Releases 下载同版本的 `saltedfish-extension-<版本>.zip`。解压到以后不会挪动的文件夹再选它。
4. 打开 SaltedFish 扩展，粘贴配对码，点“连接”。配对码里带着服务地址，不用另填，Releases 的 ZIP 也一样。回到管理页确认该浏览器在线。
5. 接入 Agent，重载客户端的 MCP 连接，再明确选择浏览器和标签页开始操作。

配对码不是管理页登录码。浏览器配对与 Agent 授权分别管理；配对本身不会授予 Agent 访问权限。不要把扩展目录、客户端配置或配对码当作公开资料分享。

手动加载后保持扩展文件夹路径固定。换文件夹或移除重装会丢失原扩展存储；在管理页原浏览器的离线卡片点“重新连接”，用新配对码恢复原身份、名称、授权和记录。

同一个 Chrome 的几个配置要从同一个文件夹加载扩展，也不要一个配置用商店版、另一个用已解压的版本。扩展 ID 按文件夹路径算，ID 不同的两份 SaltedFish 同时调试时，Chrome 会断开后连上的一方（报 `DEBUGGER_CONFLICT`）；管理页的浏览器卡片会提示是哪几个配置。

需要导出 Chrome 下载文件时，可在 Chrome 所在的 Windows 电脑安装可选文件助手：`saltedfish helper install --extension-dir DIR`，其中 `DIR` 是实际加载的扩展目录。助手只在明确请求时读取对应下载文件，安装助手不启动浏览器服务。

Windows 上扩展设置页的“打开管理页”只认安装命令输出的扩展目录。同一台电脑上改用其他目录（比如 Releases 的 ZIP 解压出来的）时，它会先进登录页；运行 `saltedfish desktop register --extension-dir DIR` 登记这个目录后可以直接进入。

## 几台电脑的 Agent 同时用一个 Chrome

扩展 0.3.38 起可以同时连几个服务，比如自己的电脑一个、开发机一个：

1. 在另一台电脑上运行 `saltedfish install`，接入那台的 Agent。那台是 Windows 或 macOS 时，再[让它监听内网 IP](#windowsmacos-监听内网-ip)；Linux 默认就是。
2. 在那台的管理页“浏览器”里生成配对码。
3. 在 Chrome 里点扩展图标，在“别的电脑”里点“再连一台”，粘贴配对码。地址已经在码里，不用填。原来的连接不断。

每个 Chrome 配置分别添加，最多 8 个服务。连上以后：

- 授权、操作记录和要上传的文件都在各自的电脑上，管理页也各管各的。
- 各开各的标签页，别的电脑的标签组标题带机器名。正由一台操作的标签页，另一台能读，不能写也不能接管（`TAB_CLAIMED`）。
- 一台断线，别的照常。断线两分钟内，它的标签页仍给它留着。
- 浏览器名称和“暂停所有 Agent”是这个 Chrome 的，对每一台都生效。
- 不用了就在“别的电脑”里点“断开”：它的标签组解散，标签页留着；要再用得重新配对。

## 去掉“正在调试此浏览器”提示条

Agent 连上后，Chrome 在每个标签页的地址栏下方加一条“……正在调试此浏览器”的提示条，网页区域少大约 56 像素，断开调试后也不会马上消失。这是 Chrome 自己加的，扩展去不掉。

Chrome 启动时带上 `--silent-debugger-extension-api` 就不会出现。Windows 上：

1. 在打开 Chrome 用的快捷方式上右键 → 属性，在“目标”最后加一个空格和 `--silent-debugger-extension-api`。任务栏上的先右键 Chrome 图标，再右键菜单里的“Google Chrome”。开始菜单和公共桌面上的快捷方式要管理员权限才能改。
2. 完全退出 Chrome：关掉所有 Chrome 窗口（几个 Chrome 配置共用一个进程，都要关），托盘里有 Chrome 图标的也右键退出。
3. 从改好的快捷方式重新打开 Chrome。

Linux 上把参数加到启动 Chrome 的命令或 `.desktop` 文件的 `Exec` 行里，同样要完全退出再重开。

代价：

- 这条提示是 Chrome 的安全提醒。带上参数以后，**任何**使用调试接口的扩展连上来都不会提示，只装你信得过的扩展。
- 提示条上的“取消”也没了。要暂停 Agent，用扩展里的“暂停所有 Agent”或管理页。
- Chrome 没开着时，从别的软件里点链接打开的 Chrome 不带这个参数，提示条又会出现。
- 想恢复提示，删掉参数，完全退出再重开 Chrome。

## 电脑很忙时，Agent 的标签页卡住

Chrome 把后台标签页的网页进程放在最低优先级，Agent 正在操作的也一样。编译、转码把 CPU 占满时，它几乎分不到时间，命令会卡到超时；这时的报错会写明 CPU 占用。

给 Chrome 加启动参数 `--disable-renderer-backgrounding` 就不再降优先级（Windows 上用 Chrome 158 实测）。改快捷方式、完全退出再重开的步骤和上一节一样，两个参数可以一起写，中间用空格隔开。

代价是后台网页会和别的程序平分 CPU；Chrome 对后台网页定时器的限速照旧，平时多占的很少。

## 浏览器连不上时

先看管理页“浏览器”里那张卡片的状态，再到对应的电脑上处理：

| 卡片上 | 到哪台电脑 | 做什么 |
| --- | --- | --- |
| 已暂停 | Chrome 所在电脑 | 打开那个 Chrome 的 SaltedFish 扩展，点“继续连接” |
| 未连接 | Chrome 所在电脑 | 打开那个 Chrome 配置，扩展会自动连上。还连不上，看扩展里“服务”的地址，在这台电脑的浏览器里打开 `<地址>/health`：打不开就是网络或服务的问题，到下一行 |
| 未连接，`/health` 打不开 | 服务所在电脑 | `saltedfish status` 看服务在不在运行、监听哪个地址；`saltedfish logs --lines 100` 看报错。改过监听地址的，在管理页那张卡片上点“重新连接”，把新配对码粘贴到扩展的“连接设置”里 |
| 扩展重装过或换了文件夹 | 两台都要 | 在管理页原卡片点“重新连接”，到 Chrome 里粘贴新配对码，原身份、名称、授权和记录都接回来 |
| 在线，但 Agent 说找不到这个浏览器 | 服务所在电脑 | 管理页“访问权限”里看这个客户端获准使用哪些浏览器；`saltedfish doctor` 检查安装和连接 |

## Linux 服务器部署

Linux 首次执行 `saltedfish install` 时，默认监听默认路由对应的内网 IP，端口为 `18445`。多网卡或自定义端口时明确指定：

```sh
saltedfish install --host 192.168.1.10 --port 18445 --no-connect
saltedfish dashboard
```

其他电脑上的 Chrome 扩展可以连接 `http://192.168.1.10:18445`。`/mcp` 只接受服务所在电脑上的连接；开放监听地址不等于允许跨机接入 Agent。连接自己的内网 IP 也属于同机连接。

只在本机使用时：

```sh
saltedfish install --local --no-connect
```

`--local` 不能与 `--host`、`--url`、证书或内网明文选项混用。重复运行 `install` 不会自动改变既有监听方式；显式指定网络选项会重新配置。`--port` 用于首次安装，已有安装不会通过它更换端口。

### Windows、macOS 监听内网 IP

Windows 和 macOS 默认只监听本机。要让别的电脑上的 Chrome 连进来，指定这台电脑的内网 IP（管理页“浏览器”里有填好 IP 的命令）：

```sh
saltedfish install --host 192.168.1.10 --no-connect
```

端口不变，`127.0.0.1` 也还能用，这台电脑上的 Chrome 和 Agent 不用重连。系统问是否放行 node 时选“允许”。IP 变了就用新 IP 再运行一次，用旧 IP 配对的 Chrome 要重新配对。改回只监听本机：`saltedfish install --local --no-connect`。

### HTTP 与 HTTPS

HTTP/WS 不加密，只在可信内网使用。首次安装指定私网 IP 时会自动配置内网明文模式；公网地址必须使用证书，不支持公网或通配地址上的明文监听。不要直接把管理页和浏览器连接端口暴露到不可信网络。

HTTPS 安装需要同时指定监听地址、访问地址、证书和私钥。以下地址仅作示例，证书须覆盖访问地址中的主机：

```sh
saltedfish install --host 192.168.1.10 --port 18445 --url https://192.168.1.10:18445 --cert /path/server.crt --key /path/server.key --local-port 18446 --no-connect
```

`--cert` 与 `--key` 必须成对提供。证书文件不能包含私钥；初始化会检查证书有效期、主机匹配和密钥匹配。`--local-port` 指定仅回环可访问的辅助端口。Chrome 必须信任所用证书。

已有安装先停止服务，再修改监听配置：

```sh
saltedfish stop
saltedfish configure-server --host 192.168.1.10 --url http://192.168.1.10:18445 --allow-insecure-lan
saltedfish start
```

`configure-server` 的明文内网模式必须显式传入 `--allow-insecure-lan`；HTTPS 使用 `--cert`、`--key`，不能同时启用明文模式。地址里的端口要和服务的一致。改用 HTTPS 后，核对扩展和 Agent 配置中的地址。Linux 更新原路径下的证书文件后，可向服务发送 `SIGHUP`；新证书校验失败时继续使用原证书。

## 开机启动

Linux 使用 systemd：

```sh
saltedfish autostart on
saltedfish autostart status
saltedfish autostart off
```

交互安装会询问是否开启，脚本安装可传 `--autostart`。root 使用系统单元；普通用户使用用户单元，并尝试开启 linger，以便未登录时启动。没有 systemd 时，将 `saltedfish start` 加入自己的启动脚本。

这个单元只在开机时拉起服务，不负责持续守护。启停仍用 SaltedFish 命令；`systemctl stop saltedfish` 不会停止后台服务。`autostart off` 关闭开机启动，但不停止当前服务。显式 `saltedfish stop` 后，下次开机也保持停止，执行 `start` 才恢复。

同一系统或用户作用域共用 `saltedfish.service`。有多个独立安装时只有一个能用它；属于别的安装时，`autostart status` 会说明，本安装不会改它。更换 Node 路径后，运行 `upgrade` 或 `autostart on` 更新入口。

### Windows

安装和升级默认开启：登录 Windows 后启动服务，不弹窗口。启动项叫 `SaltedFish`，在任务管理器的“启动应用”里也能关。

开着时还有一个同名的计划任务，每 3 分钟检查一次，服务意外退出就重新启动，并在日志里记一行；`saltedfish stop` 停的不拉起。进程还在但没响应时不强杀，看 `saltedfish status` 的提示处理。`autostart status` 会显示自动恢复是否开启；在“任务计划程序”里禁用后，升级不会再打开。

开着时，用户级接入走 HTTP，每个 Agent 会话不再另起 node 进程；HTTP 不会替 Agent 拉起服务，自己停的要运行 `saltedfish start`。运行 `saltedfish autostart off` 后，接入改回 stdio，打开 Agent 时按需启动服务，每个会话常驻一个 node 进程。在任务管理器里关的，再运行一次 `saltedfish connect --refresh`。关过的，升级不会再打开。

用 `--home` 另装的不默认开启。macOS 没有这项设置，一直是打开 Agent 时按需启动。

## 日常命令与管理页登录

| 命令 | 用途 |
| --- | --- |
| `saltedfish status` | 查看包版本、活动运行版本和服务状态 |
| `saltedfish start` / `saltedfish stop` | 启动或停止服务 |
| `saltedfish restart` | 重启服务 |
| `saltedfish logs --lines 100` | 查看最近日志；行数为 1–1000 |
| `saltedfish doctor` | 检查安装、服务和连接 |
| `saltedfish diagnostics` | 导出诊断文件；分享前检查路径和名称 |
| `saltedfish extension` | 输出扩展目录 |
| `saltedfish dashboard` | 打开管理页 |
| `saltedfish dashboard --onboarding` | 安装后首次打开用：登录后从概览开始引导；自动接入客户端在管理页“高级管理 → 主机辅助配置” |
| `saltedfish dashboard --logout-all` | 注销全部管理页会话，不打开页面 |
| `saltedfish connect --preview` | 预览客户端接入计划 |
| `saltedfish version` | 查看命令行包版本 |

`status`、`doctor`、`start`、`stop`、`restart` 在终端里只打几行说明；输出接到管道或文件时给完整 JSON，例如 `saltedfish status > status.json`。

服务忙碌时，停止、重启和升级会拒绝打断任务。核查后可显式使用 `stop --force` 或 `restart --force`。已派发动作仍可能完成，结果不明保护不会因此清除。显式停止后，MCP 不会自动重启服务，需运行 `start`。

Windows 的 `dashboard` 默认打开浏览器；其他系统或设置 `SALTEDFISH_NO_BROWSER=1` 时，只打印登录链接和 4 位登录码。它们算同一次登录，用掉一个，另一个也失效。有效期为 5 分钟；短码不分大小写，只有最新一个有效，输错 5 次短码作废，链接仍可用。

登录链接不含长期管理员密钥，但仍不可转发。管理页会话空闲 30 分钟或达到 12 小时后失效，服务重启也会失效；退出管理页只撤销当前会话。

## 升级与回滚

```sh
saltedfish upgrade
saltedfish rollback
```

`upgrade` 检查发行包配置的更新源，用当前 Node 自带的 npm 下载新版，再切换运行快照。下载失败不改变运行版本；查询更新源失败时仍可切换到本机已安装的包。仅执行 `npm install -g saltedfish` 不会替换正在运行的快照。

切换前校验文件、数据格式和服务空闲状态。启动失败时，在数据格式兼容的前提下回到旧版；新数据已不能由旧版读取时，只向前恢复。`rollback` 不下载，只切回本机保存的上一兼容版本。原本停止的服务保持停止。

数据、配对、客户端授权和结果记录不回滚，也不会复活已撤销授权。同一版本的不同文件内容拒绝覆盖。

服务原先运行并在切换后恢复时，升级和回滚会刷新本安装接入过、仍可确认归属的客户端配置。服务原先停止时不会自动刷新，也可单独执行：

```sh
saltedfish connect --refresh
```

`connect --refresh` 只更新已登记连接的工具目录版本及必要连接信息，保留原授权、信任和禁用状态，不重新授权，不能与其他接入选项混用。无法确认归属或已经恢复的配置会跳过并报告；需显式更新时，用 `connect --clients ... --keep-approvals`。已打开的客户端必须重连，进行中的会话可能仍保留旧工具目录。Claude Desktop 需完全退出后再刷新，随后重启。

### 扩展更新

手动加载的扩展不会由 Chrome 自动更新。服务提供新版后，扩展图标显示 `NEW`。点图标，再点“去设置页更新”，在打开的设置页里点“更新”；首次选择 Chrome 实际加载的扩展文件夹，并允许编辑。扩展从已配对服务下载、校验文件后写入并重载，配对保留。Agent 正在操作时不能更新。更新或重新加载后一直没连回来，再点一次扩展图标，按提示点“重新加载”。

从管理页或 Releases 下载 ZIP 装的扩展也这样更新。不要把新版 ZIP 解压到另一个文件夹重新加载：换了文件夹，Chrome 会当成另一个扩展，配对和设置都不在了，得到管理页原卡片点“重新连接”接回。

多个 Chrome 配置共用文件夹时，一个配置更新文件后，其他配置可能只需重新加载。管理页提示“扩展需要重新加载”时，即使显示版本已是新的，也应在 Chrome 扩展页重新加载。

扩展的一键更新只升不降；服务回滚不会通过这条通道降级其他电脑上的扩展。本机由安装管理器维护的扩展目录则随运行快照同步，代码变化后仍需重新加载。功能缺失时按提示更新服务或扩展，不要反复重试原动作。

## 中断恢复

升级中断或提示遗留维护记录时：

```sh
saltedfish status
saltedfish logs
saltedfish recover-lock
```

`recover-lock` 核对管理事务、运行身份和实际数据格式，完成升级或安全退回，不杀进程，不恢复旧数据库。服务忙碌、不可达或记录损坏时会保留现场并说明下一步。不要手动删除维护记录来绕过保护。管理命令被中途结束、只留下锁时不用处理，下一个命令会接管。

只有确认运行记录已经陈旧时，才用 `saltedfish recover-lock --forget-run local` 丢弃该记录。它只处理记录，不停止进程；不能用来解除浏览器动作的结果不明保护。后者见[管理页功能指南](product-features.md)。

## 数据目录与独立安装

| 系统 | 默认安装数据根目录 |
| --- | --- |
| Windows | `%LOCALAPPDATA%/SaltedFish/npm` |
| Linux / macOS | `$XDG_DATA_HOME/saltedfish`；未设置时为主目录下依次为 `.local`、`share`、`saltedfish` 的目录 |

使用 `SALTEDFISH_HOME` 或每次传入 `--home DIR` 指定独立根目录。运行快照在 `versions`，固定入口为 `launcher.mjs`；服务数据在 `data/local`，扩展在 `data/local/extension`，管理日志在 `logs`。多套安装使用不同根目录和端口，不会互相接管。

凭据、SQLite、结果及配置备份均属于私有数据。备份与清理说明见[限制与数据说明](beta-limitations.md)。

## 离线 TGZ 安装

从 [GitHub Releases](https://github.com/finmoor/saltedfish/releases) 下载 TGZ（页面上每个文件都标着 SHA256，可以先核对）后：

```sh
npm install -g ./saltedfish-0.3.43.tgz
saltedfish install
```

已有服务升级时，安装 TGZ 后执行 `saltedfish upgrade --no-fetch`，跳过联网检查。包内包含运行依赖，不含用户数据或凭据；Node.js 仍需另行准备。

## 卸载

先关闭使用 SaltedFish 的 Agent，并确认没有在途操作。需要恢复客户端原配置时，先运行 `connect --history` 和 `connect --restore ID`；文件有后续改动时恢复会拒绝覆盖，也可在客户端手动移除该连接。

先运行 `saltedfish autostart off`（macOS 不用）。Windows 若注册过设置入口或可选助手，按需要运行 `saltedfish desktop unregister`、`saltedfish helper uninstall`。然后：

```sh
saltedfish stop
npm uninstall -g saltedfish
```

卸载 npm 包不会自动移除 Chrome 扩展、客户端配置、数据和运行快照。

从每个 Chrome 配置移除扩展：打开 `chrome://extensions`，在 SaltedFish 上点“移除”。每个配置各装一份，要分别移除；别的电脑上的 Chrome 也一样。手动解压的扩展文件夹随后可以删掉。

数据按你的打算二选一：

- **以后还要用**：保留安装数据根目录（见[数据目录与独立安装](#数据目录与独立安装)）。重新安装 npm 包并运行 `saltedfish install` 后，接着用原来的配对、授权和记录。
- **永久清理**：确认服务已停止、没有别的安装用同一个根目录，再删除安装数据根目录。里面有配对、客户端授权、操作记录、结果文件和随服务安装的扩展目录，删了不能恢复；还有 Chrome 加载着那个扩展目录的，先在 Chrome 里移除扩展。

不要删除仍被其他安装或 Chrome 使用的文件夹。
