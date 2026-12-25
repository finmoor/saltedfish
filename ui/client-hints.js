export function clientReloadHint(client, label) {
  if (client === 'claude-desktop') return '完全退出并重启 Claude Desktop，在应用里确认审批';
  if (client === 'workbuddy') return '在 WorkBuddy 的 MCP 设置里刷新并批准 SaltedFish，再新开会话';
  return `在 ${label} 里新开会话或重载 MCP`;
}

export function clientImportHint(client) {
  if (client === 'claude-desktop') return 'Desktop 要和服务在同一台电脑上。合并到“设置 → 开发者 → 编辑配置”打开的 claude_desktop_config.json，完全退出并重启，在应用里确认审批。找不到 saltedfish 命令时，改用 node 和 npm-cli.js 的绝对路径。';
  if (client === 'workbuddy') return '合并到 WorkBuddy 的 mcp.json（默认 ~/.workbuddy/mcp.json，不能有注释），在 MCP 设置里刷新并批准，再新开会话。';
  if (client === 'codebuddy') return '按顺序合并到第一个存在的：~/.codebuddy/.mcp.json、~/.codebuddy/mcp.json、~/.codebuddy.json，都没有就建第一个；设了 CODEBUDDY_CONFIG_DIR 就用那个目录。重载 MCP，按提示确认审批。';
  return '合并到服务这台电脑上这个 Agent 的 MCP 配置，再新开会话或重载 MCP。';
}
