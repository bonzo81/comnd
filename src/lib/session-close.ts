/**
 * Tab-close confirmation — decides whether closing one session tab must ask
 * first.
 *
 * Pure logic only; the dialog and the teardown live in main.ts. "Live" means
 * the same thing the session limit and window close mean
 * (`duplicate-session.ts`): connecting or connected. A dropped connection
 * keeps its tab open for Reconnect and a failed attempt keeps it open for
 * Retry, but neither holds an SSH session, so closing them must be silent
 * (issue #306).
 */

import { isLiveSession, type SessionLifecycle } from "./duplicate-session";

/** True when closing this tab would terminate a live SSH session. */
export function shouldConfirmSessionClose(state: SessionLifecycle): boolean {
  return isLiveSession(state);
}
