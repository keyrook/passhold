export function notaryProfile(env?: NodeJS.ProcessEnv): string;
export function notarize(file: string, profile: string): { id: string; status: string; message?: string };
export function staple(path: string): void;
