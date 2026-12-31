// Pure deterministic challenge detection over sanitized DOM signals.
// Detects 2FA/OTP prompts, Cloudflare interstitials, CAPTCHA widgets and
// email/phone verification screens. Never sees or returns secret values.
import type { PageChallengeSignals } from "./vault-types.js";

export type ChallengeKind = "two_factor" | "cloudflare" | "captcha" | "email_phone_verification";

export type ChallengeDetection = {
  kind: ChallengeKind;
  label: string;
  detail: string;
  confidence: "high" | "medium";
};

function list(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item || "").toLowerCase()) : [];
}

function anyIncludes(haystack: string, patterns: RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(haystack));
}

function anyListIncludes(items: string[], patterns: RegExp[]): boolean {
  return items.some((item) => anyIncludes(item, patterns));
}

export function detectChallenge(signals: Partial<PageChallengeSignals> | null | undefined): ChallengeDetection | null {
  if (!signals || typeof signals !== "object") return null;
  const url = String(signals.url || "").toLowerCase();
  const title = String(signals.title || "").toLowerCase();
  const text = String(signals.text || "").toLowerCase().slice(0, 6000);
  const inputs = list(signals.inputHints);
  const iframes = list(signals.iframeHints);
  const selectors = list(signals.selectorHits);
  const urlAndTitle = `${url} ${title}`;

  // Cloudflare interstitials / Turnstile challenges.
  const cloudflareSignal =
    /challenges\.cloudflare\.com|\/cdn-cgi\/challenge-platform/.test(urlAndTitle) ||
    /challenges\.cloudflare\.com|cf-chl|challenge-platform/.test(iframes.join(" ") + " " + selectors.join(" ")) ||
    /just a moment|attention required.*cloudflare/.test(title) ||
    /checking your browser|verify you are human.*cloudflare|cloudflare ray id|enable javascript and cookies to continue|checking if the site connection is secure/.test(text);
  if (cloudflareSignal) {
    return {
      kind: "cloudflare",
      label: "Cloudflare security check",
      detail: "Cloudflare is verifying this browser before the page can continue.",
      confidence: "high",
    };
  }

  // CAPTCHA widgets (reCAPTCHA, hCaptcha, standalone Turnstile).
  const captchaSignal =
    anyListIncludes(iframes, [/recaptcha|hcaptcha|turnstile|captcha/]) ||
    anyListIncludes(selectors, [/recaptcha|hcaptcha|turnstile|captcha|cf-turnstile/]) ||
    /i'?m not a robot|i am not a robot|complete the captcha|solve the captcha|verify you are human|are you a robot/.test(text);
  if (captchaSignal) {
    return {
      kind: "captcha",
      label: "CAPTCHA / human check",
      detail: "The page requires a human to complete an anti-bot challenge.",
      confidence: "high",
    };
  }

  // 2FA / OTP / authenticator prompts.
  // Real prompts are short interstitials or verification pages with a form;
  // long docs/blog/settings pages merely explaining 2FA must not trigger.
  const shortBody = text.length > 0 && text.length <= 1500;
  const searchOnlyInputs =
    inputs.length > 0 &&
    inputs.every((hint) => /type=search|role=searchbox/.test(hint) && !/one-time-code|otp|totp|2fa|mfa|verification.?code/.test(hint));
  const hasInputField = inputs.length > 0 && !searchOnlyInputs;
  const longPage = text.length > 4000;
  const articleLike = /\/(docs?|blog|help|support|articles?|guides?|kb)(\/|$|\?)/.test(url) || /\b(documentation|blog|guide|docs)\b/.test(title);
  const url2fa = /\/(2fa|two-?factor|mfa|multi-?factor|totp|authenticator|verify|verification|challenge|security-?code|auth\/code|login\/code)(\/|$|\?)/.test(url);
  const pageContext = !articleLike && ((!longPage && (shortBody || hasInputField)) || (url2fa && hasInputField));
  const inputOtp = anyListIncludes(inputs, [/one-time-code|\botp\b|\btotp\b|2fa|two-?factor|mfa|verification.?code|security.?code|auth.?code|passcode|sms.?code/]);
  const text2fa = anyIncludes(text, [
    /two-?factor authentication is required/,
    /two-?step verification/,
    /2-step verification/,
    /enter (?:the |your )?(?:6|8|\d)[ -]?digit (?:code|passcode)/,
    /enter (?:the |your )?(?:verification|security|authentication|one-time|confirmation) code/,
    /we (?:sent|texted|emailed) (?:you )?a (?:verification |security |login )?(?:code|passcode)/,
    /enter the code (?:we|that we) (?:sent|texted|emailed)/,
    /authenticator app|authentication app|use your authenticator/,
    /verify your identity/,
  ]);
  const codeMention = /\b(?:code|passcode)\b/.test(text) && /enter|sent|texted|emailed|verification|security|authentication|one-time|confirmation/.test(text);
  if (inputOtp || (pageContext && (text2fa || (url2fa && codeMention)))) {
    return {
      kind: "two_factor",
      label: "Two-factor verification",
      detail: "The site is asking for a one-time code or authenticator approval.",
      confidence: inputOtp || url2fa ? "high" : "medium",
    };
  }

  // Email / phone verification links or codes. Require a short interstitial or
  // a verification/confirm URL so a long settings/docs page mentioning
  // "verify your email" does not trigger a handoff.
  const urlVerify = /\/(verify|verification|confirm|confirmation|verify-?email|verify-?phone|email-?verification|phone-?verification)(\/|$|\?)/.test(url);
  const textVerify = anyIncludes(text, [
    /verify your email|confirm your email|check your email|open the email|click the (?:verification )?link in the email/,
    /verify your phone|confirm your phone|verify your mobile|verify your phone number/,
    /we (?:sent|emailed) (?:you )?a (?:verification )?link/,
    /enter the code (?:we )?emailed|enter the code (?:we )?texted/,
  ]);
  if (textVerify && (shortBody || urlVerify)) {
    return {
      kind: "email_phone_verification",
      label: "Email or phone verification",
      detail: "The site requires the account owner to confirm an email or phone number.",
      confidence: "medium",
    };
  }

  return null;
}

/**
 * DOM probe evaluated in the agent webview. Returns sanitized challenge
 * signals only; input values are never read.
 */
export const CHALLENGE_SIGNALS_SCRIPT = `(function(){
  try {
    var text = '';
    try { text = (document.body ? (document.body.innerText || document.body.textContent || '') : '').replace(/\\s+/g, ' ').trim().slice(0, 6000); } catch (e) { text = ''; }
    var inputs = [];
    var nodes = document.querySelectorAll('input');
    for (var i = 0; i < nodes.length && inputs.length < 40; i++) {
      var el = nodes[i];
      inputs.push([
        'type=' + (el.getAttribute('type') || 'text'),
        'name=' + (el.getAttribute('name') || ''),
        'id=' + (el.getAttribute('id') || ''),
        'autocomplete=' + (el.getAttribute('autocomplete') || ''),
        'maxlength=' + (el.getAttribute('maxlength') || ''),
        'placeholder=' + (el.getAttribute('placeholder') || '')
      ].join(' ').toLowerCase());
    }
    var iframeHints = [];
    var frames = document.querySelectorAll('iframe');
    for (var j = 0; j < frames.length && iframeHints.length < 20; j++) {
      iframeHints.push(String(frames[j].getAttribute('src') || '').toLowerCase().slice(0, 240));
    }
    var selectors = [];
    var probes = ['#challenge-running', '#challenge-form', '#cf-challenge-running', '.cf-turnstile', '.g-recaptcha', '.h-captcha', 'iframe[src*="challenges.cloudflare.com"]', 'iframe[src*="recaptcha"]', 'iframe[src*="hcaptcha"]', 'iframe[src*="turnstile"]', 'input[autocomplete="one-time-code"]', 'input[name*="otp" i]', 'input[name*="totp" i]', 'input[name*="2fa" i]'];
    for (var k = 0; k < probes.length; k++) {
      try { if (document.querySelector(probes[k])) selectors.push(probes[k].toLowerCase()); } catch (e) { /* invalid probe ignored */ }
    }
    return {
      url: String(location.href || '').slice(0, 1000),
      title: String(document.title || '').slice(0, 300),
      text: text,
      inputHints: inputs,
      iframeHints: iframeHints,
      selectorHits: selectors
    };
  } catch (e) {
    return { url: '', title: '', text: '', inputHints: [], iframeHints: [], selectorHits: [] };
  }
})()`;
