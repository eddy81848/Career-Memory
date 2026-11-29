export {
  CF_ACCESS_COOKIE_NAME,
  CF_ACCESS_JWT_HEADER,
  DEFAULT_CLOCK_SKEW_SECONDS,
  DEFAULT_JWKS_CACHE_TTL_SECONDS,
  DEFAULT_JWKS_REFRESH_COOLDOWN_SECONDS,
  DEFAULT_LOCAL_DEV_EMAIL,
  LOCAL_DEV_EMAIL_HEADER,
  VERIFIED_DEV_EMAIL_HEADER,
  isProductionOrHostedRuntime,
  isProtectedDevPath,
  loadDevAccessConfig,
  normalizeTeamDomain,
  type DevAccessConfig,
  type DevAccessMode,
  type NormalizedTeamDomain,
} from "./config";

export {
  createInMemoryJwksCache,
  resetDefaultJwksCache,
  verifyCloudflareAccessJwt,
  type CloudflareAccessJwksResponse,
  type JsonWebKeyWithKid,
  type JwksCache,
  type JwksCacheEntry,
  type JwtVerificationErrorCode,
  type JwtVerificationResult,
  type VerifiedCloudflareAccessClaims,
  type VerifyJwtOptions,
} from "./jwt-verifier";

export {
  buildDevAccessDeniedResponse,
  extractAccessToken,
  verifyDeveloperRequest,
  type BuildDevAccessDeniedOptions,
  type DevAccessDecision,
  type DevAccessDependencies,
  type DevAccessErrorCode,
  type DeveloperIdentity,
} from "./guard";
