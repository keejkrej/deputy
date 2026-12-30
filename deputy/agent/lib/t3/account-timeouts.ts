// A device operation refreshes the directory, verifies the supervised MCP grant,
// then runs a bounded host request. Allow for transport cleanup before retrying.
export const ACCOUNT_LOOKUP_MS = 30_000;
export const HOST_AUTHORIZATION_MS = 25_000;
export const HOST_RPC_MS = 35_000;
export const HOST_SELECTION_MS = ACCOUNT_LOOKUP_MS + HOST_AUTHORIZATION_MS;
export const DEVICE_OPERATION_MS = HOST_SELECTION_MS + HOST_RPC_MS + 5_000;

// Project validation and launch are separate, sequential device operations.
export const LAUNCH_LEASE_MS = 2 * DEVICE_OPERATION_MS + 10_000;
