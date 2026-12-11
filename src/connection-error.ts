/** Guidance authored by the extension that is safe to show without inspecting the cause. */
export class ConnectionActionError extends Error {}

/** Only missing metadata visibility permits a disclosed development-session fallback. */
export class MySqlSessionUnavailableError extends ConnectionActionError {}
export class MySqlSessionMismatchError extends ConnectionActionError {}
