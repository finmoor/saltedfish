/**
 * 比较扩展版本号（manifest 的 version，点分数字）：candidate 比 current 新时为真。
 * @param {string} candidate
 * @param {string} current
 */
export function isNewerVersion(candidate, current) {
  const next = String(candidate).split('.').map(Number), now = String(current).split('.').map(Number);
  for (let index = 0; index < Math.max(next.length, now.length); index++) {
    const difference = (next[index] || 0) - (now[index] || 0);
    if (difference) return difference > 0;
  }
  return false;
}

// 0.3.21 起扩展握手带 codeVersion（后台代码编译进去的版本）；没带的是 0.3.20 及更早的代码。
const LAST_WITHOUT_CODE_VERSION = '0.3.20';
const DOTTED = /^\d+(?:\.\d+)*$/;

/**
 * 扩展文件比后台在跑的代码新时给出说明，否则为空。Chrome 有时沿用旧的后台脚本：共用的扩展文件夹在这个配置关着时
 * 被另一个配置更新过，再打开时 manifest 是新的、代码还是旧的，重启也不换，重新加载才好。
 * @param {{ version?: string, codeVersion?: string }} profile
 * @returns {string}
 */
export function staleCodeHint(profile) {
  const code = profile.codeVersion || LAST_WITHOUT_CODE_VERSION;
  if (!profile.version || !DOTTED.test(profile.version) || !DOTTED.test(code) || !isNewerVersion(profile.version, code)) return '';
  return `扩展文件已是 ${profile.version}，后台还在跑${profile.codeVersion ? ` ${code} 的` : '旧'}代码。到 chrome://extensions 找到 SaltedFish 点重新加载，名称和配对都会保留。`;
}

/**
 * 这个组合做不了只读执行：Chrome 159 起副作用检查连“等结果”那一步也管，0.3.38 及更早的扩展连 1+1 都会被拦。
 * @param {{ codeVersion?: string, userAgent?: string }} profile
 */
export function readOnlyBroken(profile) {
  const code = profile.codeVersion || LAST_WITHOUT_CODE_VERSION;
  return Number(/Chrome\/(\d+)/.exec(profile.userAgent ?? '')?.[1]) >= 159 && DOTTED.test(code) && isNewerVersion('0.3.39', code);
}

export const SELF_UPDATE_STEPS = '点这个 Chrome 工具栏上的 SaltedFish 图标，点“去设置页更新”，在打开的设置页里点“更新”。第一次会让你选扩展所在的文件夹，Chrome 问是否允许编辑时选允许。';

/**
 * 服务要求的能力这个扩展还没有。有一键更新的扩展照常点“更新”；更早的扩展要手动换一次文件，
 * 换法看文件夹从哪来：install 打印的目录随服务同步，只要刷新；ZIP 解压的目录要覆盖。
 * @param {Pick<import('../src/shared.js').ProfileInfo, 'capabilities'> | undefined} profile
 */
export function extensionRefreshInstruction(profile) {
  if (profile?.capabilities?.includes('self-update-v1')) return '扩展需要更新。' + SELF_UPDATE_STEPS;
  return '扩展需要更新。这个 Chrome 加载的是 saltedfish install 打印的目录时，到 chrome://extensions 刷新 SaltedFish 就行；加载的是 ZIP 解压出来的文件夹时，下载新的扩展包，解压后覆盖原来的文件夹（路径不要变），再刷新。名称和配对都会保留。';
}
