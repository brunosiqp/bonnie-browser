/** All values below are synthetic and exist only inside this test app. */

export const SITE_NAME = "Acme Portal";

export const DEMO_EMAIL = "demo@acme.test";
export const DEMO_PASSWORD = "acme-demo-Passw0rd!";

export const TOTP_EMAIL = "totp@acme.test";
export const TOTP_PASSWORD = "acme-totp-Passw0rd!";
/** Base32 shared secret for the TOTP account (RFC 6238, SHA-1, 30 s, 6 digits). */
export const TOTP_SECRET = "ACMEPORTALTOTPSECRET234567ABCDEF";

export const MAIL_EMAIL = "mail@acme.test";
export const MAIL_PASSWORD = "acme-mail-Passw0rd!";

export type SecondFactor = "none" | "totp" | "email";

export interface TestAccount {
  email: string;
  password: string;
  secondFactor: SecondFactor;
}

export const ACCOUNTS: readonly TestAccount[] = [
  { email: DEMO_EMAIL, password: DEMO_PASSWORD, secondFactor: "none" },
  { email: TOTP_EMAIL, password: TOTP_PASSWORD, secondFactor: "totp" },
  { email: MAIL_EMAIL, password: MAIL_PASSWORD, secondFactor: "email" },
];

export const SESSION_COOKIE = "acme_session";
export const PENDING_COOKIE = "acme_pending";
export const COOKIE_PREF_COOKIE = "acme_cookie_pref";

export const DEFAULT_CLI_PORT = 4780;
