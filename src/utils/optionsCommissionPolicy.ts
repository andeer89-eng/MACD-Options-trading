/**
 * Shared OPTION commission policy.
 *
 * The supported per-contract commission ceiling lives here so server code
 * (replay, routes) can validate the same limit without importing the
 * browser-owned options portfolio module.
 */
export const OPTIONS_COMMISSION_PER_CONTRACT_MAX = 5;
