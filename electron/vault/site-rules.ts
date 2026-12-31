// Deterministic, hard-coded autofill site rules.
//
// No model output can supply selectors, URLs, or values to this module. Each
// vault field maps to a fixed semantic role, and selectors are a fixed list
// (optionally overridden by exact hostname rules).
import type { VaultItemType } from "./vault-types.js";
import {
  fieldNameTokens,
  isApiKeyFieldName,
  isCardSecretFieldName,
  isPasswordFieldName,
} from "./secret-fields.js";

export type FieldRole =
  | "username"
  | "password"
  | "cardholder"
  | "cardnumber"
  | "expmonth"
  | "expyear"
  | "expiry"
  | "cvv"
  | "firstname"
  | "lastname"
  | "fullname"
  | "email"
  | "phone"
  | "address"
  | "city"
  | "state"
  | "postal"
  | "country"
  | "api_key";

type SiteRule = {
  hosts: string[];
  roles: Partial<Record<FieldRole, string[]>>;
};

const SITE_RULES: SiteRule[] = [
  {
    hosts: ["github.com"],
    roles: {
      username: ["#login_field", 'input[name="login"]', 'input[autocomplete="username"]'],
      password: ["#password", 'input[name="password"]', 'input[type="password"]'],
    },
  },
  {
    hosts: ["linkedin.com"],
    roles: {
      username: ["#username", 'input[autocomplete="username"]', 'input[name="session_key"]'],
      password: ["#password", 'input[name="session_password"]', 'input[type="password"]'],
    },
  },
  {
    hosts: ["google.com"],
    roles: {
      username: ["#identifierId", 'input[name="identifier"]', 'input[type="email"]'],
      password: ['input[name="Passwd"]', 'input[name="password"]', 'input[type="password"]'],
    },
  },
  {
    hosts: ["microsoft.com", "microsoftonline.com", "live.com"],
    roles: {
      username: ['input[name="loginfmt"]', 'input[type="email"]', "#i0116"],
      password: ['input[name="passwd"]', "#i0118", 'input[type="password"]'],
    },
  },
  {
    hosts: ["amazon.com"],
    roles: {
      username: ["#ap_email", 'input[name="email"]', 'input[type="email"]'],
      password: ["#ap_password", 'input[name="password"]', 'input[type="password"]'],
    },
  },
  {
    hosts: ["facebook.com"],
    roles: {
      username: ["#email", 'input[name="email"]'],
      password: ["#pass", 'input[name="pass"]', 'input[type="password"]'],
    },
  },
  {
    hosts: ["x.com", "twitter.com"],
    roles: {
      username: ['input[autocomplete="username"]', 'input[name="text"]', 'input[name="session[username_or_email]"]'],
      password: ['input[name="password"]', 'input[type="password"]'],
    },
  },
];

// Header/sidebar search inputs must never be treated as a username field.
const SEARCHISH_INPUT_SKIP = [
  ':not([type="search"])',
  ':not([role="searchbox"])',
  ':not([name*="search" i])',
  ':not([id*="search" i])',
  ':not([placeholder*="search" i])',
  ':not([aria-label*="search" i])',
  ':not([name*="query" i])',
  ':not([id*="query" i])',
  ':not([placeholder*="query" i])',
  ':not([aria-label*="query" i])',
  ':not([name*="filter" i])',
  ':not([id*="filter" i])',
  ':not([placeholder*="filter" i])',
  ':not([aria-label*="filter" i])',
].join("");

const GENERIC_TEXT_USERNAME_SELECTORS = [
  // Prefer a form that actually contains a password input (login form).
  `form:has(input[type="password"]) input[type="text"]${SEARCHISH_INPUT_SKIP}`,
  `form input[type="text"]${SEARCHISH_INPUT_SKIP}`,
];

const COMMON_ROLE_SELECTORS: Record<FieldRole, string[]> = {
  username: [
    'input[autocomplete="username"]',
    'input[type="email"]',
    'input[name="email"]',
    'input[id="email"]',
    'input[name="username"]',
    'input[id="username"]',
    `input[name*="email" i]${SEARCHISH_INPUT_SKIP}`,
    `input[id*="email" i]${SEARCHISH_INPUT_SKIP}`,
    `input[name*="user" i]${SEARCHISH_INPUT_SKIP}`,
    `input[id*="user" i]${SEARCHISH_INPUT_SKIP}`,
    ...GENERIC_TEXT_USERNAME_SELECTORS,
  ],
  password: ['input[autocomplete="current-password"]', 'input[type="password"]'],
  cardholder: ['input[autocomplete="cc-name"]', 'input[name*="cardholder" i]', 'input[name*="holder" i]', 'input[id*="cardholder" i]'],
  cardnumber: [
    'input[autocomplete="cc-number"]',
    'input[name*="cardnumber" i]',
    'input[name*="card_number" i]',
    'input[name*="card-number" i]',
    'input[name="number"]',
    'input[id*="cardnumber" i]',
    'input[id*="card-number" i]',
  ],
  expmonth: ['input[autocomplete="cc-exp-month"]', 'select[autocomplete="cc-exp-month"]', 'select[name*="month" i]', 'input[name*="month" i]', 'input[id*="month" i]'],
  expyear: ['input[autocomplete="cc-exp-year"]', 'select[autocomplete="cc-exp-year"]', 'select[name*="year" i]', 'input[name*="year" i]', 'input[id*="year" i]'],
  expiry: ['input[autocomplete="cc-exp"]', 'input[name*="exp" i]', 'input[id*="exp" i]'],
  cvv: ['input[autocomplete="cc-csc"]', 'input[name*="cvv" i]', 'input[name*="cvc" i]', 'input[name*="csc" i]', 'input[id*="cvv" i]', 'input[id*="cvc" i]'],
  firstname: [
    'input[autocomplete="given-name"]',
    'input[name="first_name"]',
    'input[name="firstname"]',
    'input[id="first_name"]',
    'input[id="firstname"]',
    'input[name="fname"]',
    'input[name*="first" i]',
    'input[id*="first" i]',
    'input[name*="given" i]',
    'input[id*="given" i]',
  ],
  lastname: [
    'input[autocomplete="family-name"]',
    'input[name="last_name"]',
    'input[name="lastname"]',
    'input[id="last_name"]',
    'input[id="lastname"]',
    'input[name="lname"]',
    'input[name*="last" i]',
    'input[id*="last" i]',
    'input[name*="family" i]',
    'input[id*="family" i]',
    'input[name*="surname" i]',
    'input[id*="surname" i]',
  ],
  fullname: ['input[autocomplete="name"]', 'input[name="name"]', 'input[name*="fullname" i]', 'input[name*="full_name" i]', 'input[id*="fullname" i]', 'input[id*="full_name" i]', 'input[id*="name" i]'],
  email: ['input[autocomplete="email"]', 'input[type="email"]', 'input[name="email"]', 'input[id="email"]'],
  phone: ['input[autocomplete="tel"]', 'input[type="tel"]', 'input[name*="phone" i]', 'input[id*="phone" i]'],
  address: ['input[autocomplete="street-address"]', 'input[name*="address" i]', 'input[id*="address" i]'],
  city: ['input[autocomplete="address-level2"]', 'input[name*="city" i]', 'input[id*="city" i]'],
  state: ['input[autocomplete="address-level1"]', 'select[autocomplete="address-level1"]', 'input[name*="state" i]', 'input[id*="state" i]'],
  postal: ['input[autocomplete="postal-code"]', 'input[name*="zip" i]', 'input[name*="postal" i]', 'input[id*="zip" i]'],
  country: ['select[autocomplete="country"]', 'input[autocomplete="country"]', 'select[name*="country" i]', 'input[name*="country" i]'],
  api_key: [
    'input[name*="api" i][name*="key" i]',
    'input[id*="api" i][id*="key" i]',
    'input[name="apiKey"]',
    'input[name="api_key"]',
    'input[name="token"]',
    'input[name*="access_token" i]',
  ],
};

function hostMatches(hostname: string, host: string): boolean {
  const h = hostname.toLowerCase();
  return h === host || h.endsWith(`.${host}`);
}

function normalizeKey(key: string): string {
  return String(key || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function fieldRoleFor(type: VaultItemType, fieldKey: string): FieldRole | null {
  const key = normalizeKey(fieldKey);
  if (!key) return null;
  if (type === "login") {
    if (isPasswordFieldName(fieldKey)) return "password";
    if (key === "username" || key === "user" || key === "userid" || key === "email" || key === "emailaddress" || key === "login" || key === "identifier" || key === "account" || key === "phone") return "username";
    return null;
  }
  if (type === "card") {
    if (/cardholder|holdername|nameoncard|^name$|^fullname$/.test(key)) return "cardholder";
    if (/cardnumber|^number$|^cardno$|^pan$|^card$/.test(key)) return "cardnumber";
    if (/exp(iry|iration)?month|^month$|^mm$/.test(key)) return "expmonth";
    if (/exp(iry|iration)?year|^year$|^yyyy$/.test(key)) return "expyear";
    if (/exp(iry|iration)$|^exp$|^expdate$/.test(key)) return "expiry";
    if (isCardSecretFieldName(fieldKey)) return "cvv";
    if (/zip|postal/.test(key)) return "postal";
    return null;
  }
  if (type === "identity") {
    const tokens = fieldNameTokens(fieldKey);
    const compact = tokens.join("");
    const firstName =
      tokens.includes("firstname") ||
      tokens.includes("fname") ||
      tokens.includes("givenname") ||
      compact === "firstname" ||
      compact === "givenname" ||
      (tokens.includes("first") && tokens.includes("name")) ||
      (tokens.includes("given") && tokens.includes("name"));
    const lastName =
      tokens.includes("lastname") ||
      tokens.includes("lname") ||
      tokens.includes("surname") ||
      tokens.includes("familyname") ||
      compact === "lastname" ||
      compact === "familyname" ||
      compact === "surname" ||
      (tokens.includes("last") && tokens.includes("name")) ||
      (tokens.includes("family") && tokens.includes("name"));
    if (firstName) return "firstname";
    if (lastName) return "lastname";
    if (compact === "name" || compact === "fullname" || tokens.includes("fullname")) return "fullname";
    if (/email/.test(key)) return "email";
    if (/phone|mobile|tel/.test(key)) return "phone";
    if (/address|street/.test(key)) return "address";
    if (/^city$|town/.test(key)) return "city";
    if (/^state$|province|region/.test(key)) return "state";
    if (/zip|postal/.test(key)) return "postal";
    if (/country/.test(key)) return "country";
    return null;
  }
  if (type === "api_key") {
    if (isApiKeyFieldName(fieldKey)) return "api_key";
    return null;
  }
  return null;
}

export function selectorsForRole(origin: string, role: FieldRole): string[] {
  let hostname = "";
  try {
    hostname = new URL(origin).hostname.toLowerCase();
  } catch {
    return [...COMMON_ROLE_SELECTORS[role]];
  }
  const out: string[] = [];
  for (const rule of SITE_RULES) {
    if (!rule.hosts.some((host) => hostMatches(hostname, host))) continue;
    for (const selector of rule.roles[role] || []) if (!out.includes(selector)) out.push(selector);
  }
  for (const selector of COMMON_ROLE_SELECTORS[role]) if (!out.includes(selector)) out.push(selector);
  return out;
}

export function siteRuleHosts(): string[] {
  return SITE_RULES.flatMap((rule) => rule.hosts);
}
