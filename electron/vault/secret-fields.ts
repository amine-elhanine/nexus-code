// Shared, token-bounded classification for secret-bearing field names.
//
// Names are split on separators and camelCase boundaries, then compared as
// whole tokens or compact phrases. This keeps "passport", "compass", "bypass",
// and "pass" out while still matching composed names like `card_number`,
// `client_secret`, or `one-time-code`.

function nameTokens(raw: string): string[] {
  return String(raw || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

const SECRET_COMPACT = new Set([
  "password", "passwd", "pwd", "passphrase", "passcode", "pin", "pincode",
  "secret", "clientsecret", "token", "authtoken", "accesstoken", "refreshtoken", "bearertoken",
  "apikey", "key", "privatekey",
  "cardnumber", "cardno", "cardnum", "cardcode", "pan",
  "ccnumber", "ccnum",
  "cvv", "cvc", "csc", "cvn", "securitycode",
  "seed", "seedphrase", "recovery", "recoverycode", "ssn",
  "otp", "totp", "2fa", "mfa", "onetime", "onetimecode",
]);

const SECRET_TOKENS = new Set([
  "password", "passwd", "pwd", "passphrase", "passcode", "pin", "pincode",
  "secret", "clientsecret", "token", "authtoken", "accesstoken", "refreshtoken", "bearertoken",
  "apikey", "cardnumber", "cardno", "cardcode", "pan",
  "cvv", "cvc", "csc", "cvn", "securitycode",
  "seed", "seedphrase", "recovery", "recoverycode", "ssn",
  "otp", "totp", "2fa", "mfa", "onetime", "onetimecode",
]);

// Multi-part words glued together without separators (`userpassword`,
// `input[autocomplete="one-time-code"]`). Short tokens like "token"/"secret"
// are deliberately absent so "tokenizer"/"secretary" stay clean.
const SECRET_CONTAINS = [
  "password", "passwd", "passphrase", "passcode", "pincode", "pwd",
  "apikey", "privatekey", "clientsecret",
  "authtoken", "accesstoken", "refreshtoken", "bearertoken",
  "cardnumber", "securitycode", "cardcode",
  "ccnumber", "ccnum",
  "seedphrase", "recoverycode", "onetimecode",
];

export function isSecretFieldName(name: string): boolean {
  const tokens = nameTokens(name);
  if (!tokens.length) return false;
  const compact = tokens.join("");
  if (SECRET_COMPACT.has(compact)) return true;
  if (tokens.some((token) => SECRET_TOKENS.has(token))) return true;
  return SECRET_CONTAINS.some((needle) => compact.includes(needle));
}

const PASSWORD_TOKENS = new Set(["password", "passwd", "pwd", "passphrase", "passcode", "pin", "pincode"]);
const PASSWORD_CONTAINS = ["password", "passwd", "passphrase", "passcode", "pincode", "pwd"];

export function isPasswordFieldName(name: string): boolean {
  const tokens = nameTokens(name);
  if (!tokens.length) return false;
  const compact = tokens.join("");
  if (PASSWORD_TOKENS.has(compact)) return true;
  if (tokens.some((token) => PASSWORD_TOKENS.has(token))) return true;
  return PASSWORD_CONTAINS.some((needle) => compact.includes(needle));
}

const CARD_SECRET_TOKENS = new Set(["cvv", "cvc", "csc", "cvn", "securitycode", "cardcode"]);

export function isCardSecretFieldName(name: string): boolean {
  const tokens = nameTokens(name);
  if (!tokens.length) return false;
  const compact = tokens.join("");
  if (CARD_SECRET_TOKENS.has(compact)) return true;
  if (tokens.some((token) => CARD_SECRET_TOKENS.has(token))) return true;
  return compact.includes("securitycode") || compact.includes("cardcode");
}

const API_KEY_COMPACT = new Set(["apikey", "key", "token", "secret", "clientsecret", "accesstoken", "authtoken", "refreshtoken", "bearertoken", "privatekey"]);
const API_KEY_TOKENS = new Set(["apikey", "token", "secret", "clientsecret", "privatekey"]);
const API_KEY_CONTAINS = ["apikey", "clientsecret", "accesstoken", "authtoken", "refreshtoken", "bearertoken", "privatekey"];

export function isApiKeyFieldName(name: string): boolean {
  const tokens = nameTokens(name);
  if (!tokens.length) return false;
  const compact = tokens.join("");
  if (API_KEY_COMPACT.has(compact)) return true;
  if (tokens.some((token) => API_KEY_TOKENS.has(token))) return true;
  return API_KEY_CONTAINS.some((needle) => compact.includes(needle));
}

export function fieldNameTokens(raw: string): string[] {
  return nameTokens(raw);
}
