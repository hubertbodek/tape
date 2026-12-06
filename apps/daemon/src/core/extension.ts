// Extension IDs and Chrome Web Store coordinates.
//
// Once the extension is uploaded to the Chrome Web Store (#22), paste its 32-character item ID into
// CHROME_WEB_STORE_ID below. That single change:
//   - adds the store ID to EXTENSION_IDS (daemon /ext WebSocket and HTTP origin checks)
//   - makes resolveChromeWebStoreId() / chromeWebStoreUrl() return the store URL on GET /api/setup
//     so the Setup screen shows the Chrome Web Store install button
//
// See assets/chrome-web-store/SUBMISSION.md for the full submission and post-upload checklist.

/** Chrome extension IDs are 32 lowercase letters in a–p (base16 shifted to 'a'). */
const EXTENSION_ID_RE = /^[a-p]{32}$/;

/** Derived from the `key` in apps/extension/manifest.json; keeps unpacked dev/fallback copies on one ID. */
export const UNPACKED_EXTENSION_ID = "eadginnlmnbjmbijlfekmiejefbhecfa";

/**
 * Chrome Web Store item ID for Tape Capture, or null until the store listing exists (#22).
 * Find it in the Developer Dashboard URL or the store link:
 *   https://chromewebstore.google.com/detail/tape-capture/<id>
 */
export const CHROME_WEB_STORE_ID: string | null = null;

function normalizeExtensionId(id: string | null | undefined): string | null {
  const trimmed = id?.trim();
  return trimmed && EXTENSION_ID_RE.test(trimmed) ? trimmed : null;
}

const PINNED_STORE_ID = normalizeExtensionId(CHROME_WEB_STORE_ID);

/** Builds the Chrome Web Store listing URL for a valid 32-character extension ID, or null. */
export function chromeWebStoreUrl(id: string | null | undefined): string | null {
  const normalized = normalizeExtensionId(id);
  return normalized ? `https://chromewebstore.google.com/detail/tape-capture/${normalized}` : null;
}

/**
 * Extension IDs compiled into the daemon. The unpacked ID stays for local development and offline
 * fallback; once CHROME_WEB_STORE_ID is set, both IDs are accepted.
 */
export const EXTENSION_IDS: readonly string[] = [UNPACKED_EXTENSION_ID, ...(PINNED_STORE_ID ? [PINNED_STORE_ID] : [])];

/** Active Chrome Web Store ID: env override (for testing an unlisted item before release) or the pinned ID. */
export function resolveChromeWebStoreId(env: NodeJS.ProcessEnv = process.env): string | null {
  return normalizeExtensionId(env.TAPE_CHROME_WEB_STORE_ID) ?? PINNED_STORE_ID;
}

/** Allowed chrome-extension:// origins for /ext WebSocket upgrades and state-changing HTTP requests. */
export function allowedExtensionOrigins(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const storeId = resolveChromeWebStoreId(env);
  const extra = (env.TAPE_EXTENSION_IDS ?? "").split(",").map((id) => id.trim());
  return new Set([...EXTENSION_IDS, storeId, ...extra].filter((id): id is string => !!id).map((id) => `chrome-extension://${id}`));
}
