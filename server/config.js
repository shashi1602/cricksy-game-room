/**
 * Server configuration — override via environment variables in production.
 */
module.exports = {
  PORT: Number(process.env.PORT) || 3001,
  APP_DOMAIN: process.env.APP_DOMAIN || "flickcricket.web.app",
  GAME_NAME: process.env.GAME_NAME || "Cricksy",
  ANDROID_PACKAGE: process.env.ANDROID_PACKAGE || "com.flickcricket.app",
  /** SHA-256 cert fingerprint(s) from your release keystore (colon-separated, uppercase). */
  ANDROID_SHA256_FINGERPRINTS: (process.env.ANDROID_SHA256_FINGERPRINTS || "REPLACE_WITH_SHA256_FINGERPRINT")
    .split(",")
    .map((f) => f.trim())
    .filter(Boolean),
  IOS_TEAM_ID: process.env.IOS_TEAM_ID || "REPLACE_WITH_TEAM_ID",
  IOS_BUNDLE_ID: process.env.IOS_BUNDLE_ID || "com.flickcricket.app",
  IOS_APP_STORE_ID: process.env.IOS_APP_STORE_ID || "REPLACE_WITH_APP_STORE_ID",
  RECONNECT_GRACE_MS: Number(process.env.RECONNECT_GRACE_MS) || 10_000,
  /** Longer grace while a match is in progress so brief drops don't forfeit. */
  MATCH_RECONNECT_GRACE_MS: Number(process.env.MATCH_RECONNECT_GRACE_MS) || 45_000,
  ROOM_CODE_LENGTH: 6,
  ROOM_TTL_MS: Number(process.env.ROOM_TTL_MS) || 30 * 60 * 1000,
  /** Max wait in tournament queue before matching a system player. */
  QUEUE_TIMEOUT_MS: Number(process.env.QUEUE_TIMEOUT_MS) || 10_000
};
