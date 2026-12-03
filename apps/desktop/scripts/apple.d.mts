export const CLI_IDENTIFIER: string;
export const APP_IDENTIFIER: string;
export function checkTeam(team: string | undefined): string;
export function cliRequirement(team: string): string;
export function appRequirement(team: string): string;
export function macApp(universal?: boolean): string;
