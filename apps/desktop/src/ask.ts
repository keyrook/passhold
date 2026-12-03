/** The desktop's own requests to its worker (src/vault.ts, `DesktopRequest`), beside the web vault's. */
import { ask } from '../../web/src/client.js';
import type { AnyRequest } from '../../web/src/protocol.js';
import type { DesktopRequest } from './vault.js';

export const askDesktop = <T,>(request: DesktopRequest): Promise<T> => ask<T>(request as unknown as AnyRequest);
