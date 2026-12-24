export function isNewerVersion(candidate:string,current:string):boolean;
export function staleCodeHint(profile:{version?:string;codeVersion?:string}):string;
export function readOnlyBroken(profile: { codeVersion?: string; userAgent?: string }): boolean;
export const SELF_UPDATE_STEPS: string;
export function extensionRefreshInstruction(profile: { capabilities?: string[] } | undefined): string;
