import { TuttiAuthError } from "../core/errors";
import { type CaptchaProvider, parseDataUri } from "./captcha";
import { CookieJar } from "./cookies";
import { generatePkce, randomString } from "./pkce";

/** Full `fetch` (headers + manual redirect). The global fetch satisfies this. */
export type RawFetch = typeof fetch;

/** Auth0 / OAuth parameters. Defaults mirror the captured tutti Android client. */
export interface OAuthConfig {
  authBaseURL: string; // https://auth.tutti.ch
  clientId: string;
  redirectUri: string;
  audience: string;
  scope: string;
  uiLocales?: string;
}

export const DEFAULT_OAUTH: OAuthConfig = {
  authBaseURL: "https://auth.tutti.ch",
  clientId: "lykoMeGKh14siOyOVev0QBAB8vsSKV7b",
  redirectUri: "ch.tutti://auth.tutti.ch/android/ch.tutti/callback",
  audience: "https://api.tutti.ch",
  scope: "openid profile email",
  uiLocales: "en",
};

export interface LoginCredentials {
  username: string;
  password: string;
}

export interface OAuthTokens {
  accessToken: string;
  idToken?: string;
  tokenType: string;
  expiresIn: number;
  scope?: string;
}

// Identifies the Auth0 Android SDK; some endpoints expect it.
const AUTH0_CLIENT =
  "eyJuYW1lIjoiQXV0aDAuQW5kcm9pZCIsImVudiI6eyJhbmRyb2lkIjoiMzYifSwidmVyc2lvbiI6IjMuMTAuMCJ9";
const BROWSER_UA =
  "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Mobile Safari/537.36";
const HTML_ACCEPT =
  "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7";

function locationOf(res: Response): string {
  const loc = res.headers.get("location");
  if (!loc) {
    throw new TuttiAuthError(
      `expected a redirect but got HTTP ${res.status} with no Location`,
    );
  }
  return loc;
}

/**
 * Drive the Auth0 authorization-code + PKCE login headlessly: start the flow,
 * fetch the hosted login page, solve its captcha via the provider, submit
 * credentials, follow the redirects to the authorization code, and exchange it
 * for tokens. Returns the OAuth tokens (the access_token is then traded for a
 * tutti session via /account/authenticateJWT).
 */
export async function runLoginFlow(opts: {
  credentials: LoginCredentials;
  captcha: CaptchaProvider;
  config: OAuthConfig;
  fetch: RawFetch;
}): Promise<OAuthTokens> {
  const { credentials, captcha, config, fetch } = opts;
  const jar = new CookieJar();
  const base = config.authBaseURL;

  const htmlHeaders = (
    extra: Record<string, string> = {},
  ): Record<string, string> => ({
    "User-Agent": BROWSER_UA,
    Accept: HTML_ACCEPT,
    "Accept-Language": "en-US,en;q=0.9",
    ...(jar.header() ? { Cookie: jar.header() } : {}),
    ...extra,
  });

  // 1. /authorize — start the flow (PKCE + state + nonce).
  const pkce = await generatePkce();
  const state = randomString(32);
  const nonce = randomString(32);
  const authorizeUrl = buildAuthorizeUrl(config, pkce.challenge, state, nonce);

  let res = await fetch(authorizeUrl.toString(), {
    method: "GET",
    redirect: "manual",
    headers: htmlHeaders({ Referer: "android-app://ch.tutti/" }),
  });
  jar.storeFromResponse(res);
  const loginUrl = new URL(locationOf(res), base); // /u/login?state=<blob>

  // 2. GET the hosted login page. Auth0 serves either the classic one-page form
  //    (/u/login: username + password + captcha) or identifier-first
  //    (/u/login/identifier: username [+ captcha], then /u/login/password).
  const getPage = async (url: URL, referer: string): Promise<string> => {
    const r = await fetch(url.toString(), {
      method: "GET",
      redirect: "manual",
      headers: htmlHeaders({ Referer: referer }),
    });
    jar.storeFromResponse(r);
    const body = await r.text();
    assertLoginPage(r, body, url);
    return body;
  };
  const postForm = async (
    url: URL,
    fields: Record<string, string>,
  ): Promise<Response> => {
    const r = await fetch(url.toString(), {
      method: "POST",
      redirect: "manual",
      headers: htmlHeaders({
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: base,
        Referer: url.toString(),
      }),
      body: new URLSearchParams(fields).toString(),
    });
    jar.storeFromResponse(r);
    return r;
  };
  // Solve the page's captcha, if it has one.
  const captchaFields = async (
    html: string,
  ): Promise<Record<string, string>> => {
    const img = findCaptcha(html);
    return img ? { captcha: await captcha.solve(parseDataUri(img)) } : {};
  };

  let html = await getPage(loginUrl, "android-app://ch.tutti/");
  let afterLogin: URL;

  if (loginUrl.pathname.endsWith("/identifier")) {
    // 3a. Identifier step: username (+ captcha).
    res = await postForm(loginUrl, {
      state: formStateOf(html, loginUrl),
      username: credentials.username,
      "js-available": "true",
      "webauthn-available": "false",
      "is-brave": "false",
      "webauthn-platform-available": "false",
      action: "default",
      ...(await captchaFields(html)),
    });
    if (!res.headers.get("location")) {
      throw new TuttiAuthError(
        `login rejected at the username step (HTTP ${res.status})${pageError(await res.text())}`,
      );
    }
    const passwordUrl = new URL(locationOf(res), base);
    if (passwordUrl.pathname.includes("/authorize/resume")) {
      afterLogin = passwordUrl;
    } else {
      // 3b. Password step (+ captcha, if this page has one).
      html = await getPage(passwordUrl, loginUrl.toString());
      res = await postForm(passwordUrl, {
        state: formStateOf(html, passwordUrl),
        username: credentials.username,
        password: credentials.password,
        action: "default",
        ...(await captchaFields(html)),
      });
      if (!res.headers.get("location")) {
        throw new TuttiAuthError(
          `login rejected at the password step (HTTP ${res.status})${pageError(await res.text())}`,
        );
      }
      afterLogin = new URL(locationOf(res), base);
    }
  } else {
    // 3+4. Classic page: credentials + captcha in one form.
    res = await postForm(loginUrl, {
      state: formStateOf(html, loginUrl),
      username: credentials.username,
      password: credentials.password,
      ...(await captchaFields(html)),
    });
    if (!res.headers.get("location")) {
      throw new TuttiAuthError(
        `login rejected (HTTP ${res.status})${pageError(await res.text())}`,
      );
    }
    afterLogin = new URL(locationOf(res), base);
  }

  if (!afterLogin.pathname.includes("/authorize/resume")) {
    throw new TuttiAuthError(
      `login rejected (wrong credentials or captcha). Redirected to ${afterLogin.pathname}`,
    );
  }

  // 5. /authorize/resume — yields the authorization code (custom-scheme redirect).
  res = await fetch(afterLogin.toString(), {
    method: "GET",
    redirect: "manual",
    headers: htmlHeaders({ Referer: base }),
  });
  jar.storeFromResponse(res);
  const callback = new URL(locationOf(res)); // ch.tutti://...callback?code=...&state=...
  const code = callback.searchParams.get("code");
  if (!code)
    throw new TuttiAuthError(
      "authorization code missing from callback redirect",
    );
  if (callback.searchParams.get("state") !== state) {
    throw new TuttiAuthError("OAuth state mismatch (possible CSRF)");
  }

  // 6. Exchange the code for tokens (PKCE verifier).
  return exchangeCode(config, fetch, code, pkce.verifier);
}

/** The captcha image (data: URI) on an Auth0 login page, if any. */
export function findCaptcha(html: string): string | undefined {
  return (
    /<img[^>]*alt="captcha"[^>]*src="(data:[^"]+)"/i.exec(html)?.[1] ??
    /<img[^>]*src="(data:[^"]+)"[^>]*alt="captcha"/i.exec(html)?.[1]
  );
}

function formStateOf(html: string, url: URL): string {
  return (
    /name="state"[^>]*value="([^"]*)"/i.exec(html)?.[1] ??
    /value="([^"]*)"[^>]*name="state"/i.exec(html)?.[1] ??
    url.searchParams.get("state") ??
    ""
  );
}

/** Auth0's inline error text (wrong password, wrong captcha, ...), if shown. */
function pageError(html: string): string {
  const m =
    /id="error-element-[^"]*"[^>]*>\s*([^<]+?)\s*</i.exec(html) ??
    /class="[^"]*ulp-input-error-message[^"]*"[^>]*>\s*([^<]+?)\s*</i.exec(
      html,
    );
  return m ? `: ${m[1]}` : "";
}

/** Fail with a clear message when we didn't get a login form (Cloudflare, errors). */
function assertLoginPage(res: Response, html: string, url: URL): void {
  if (
    res.headers.get("cf-mitigated") === "challenge" ||
    /<title>[^<]*security check/i.test(html)
  ) {
    throw new TuttiAuthError(
      "auth.tutti.ch answered with a Cloudflare security check instead of the login page " +
        "(this happens from datacenter/VPN IPs or after many attempts). " +
        "Try again later from your home connection, or use a session token instead (useToken).",
    );
  }
  if (res.status !== 200 || !/<form/i.test(html)) {
    throw new TuttiAuthError(
      `unexpected login page ${url.pathname} (HTTP ${res.status}); the login flow may have changed`,
    );
  }
}

function buildAuthorizeUrl(
  config: OAuthConfig,
  challenge: string,
  state: string,
  nonce: string,
): URL {
  const url = new URL("/authorize", config.authBaseURL);
  url.search = new URLSearchParams({
    audience: config.audience,
    scope: config.scope,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    state,
    nonce,
    auth0Client: AUTH0_CLIENT,
    ...(config.uiLocales ? { ui_locales: config.uiLocales } : {}),
  }).toString();
  return url;
}

/** Exchange an authorization code for tokens at Auth0's /oauth/token (as the app does). */
async function exchangeCode(
  config: OAuthConfig,
  fetch: RawFetch,
  code: string,
  verifier: string,
): Promise<OAuthTokens> {
  const tokenRes = await fetch(
    new URL("/oauth/token", config.authBaseURL).toString(),
    {
      method: "POST",
      headers: {
        "User-Agent": "okhttp/5.1.0",
        "Auth0-Client": AUTH0_CLIENT,
        "Content-Type": "application/json; charset=utf-8",
        Accept: "application/json",
      },
      body: JSON.stringify({
        client_id: config.clientId,
        grant_type: "authorization_code",
        code,
        redirect_uri: config.redirectUri,
        code_verifier: verifier,
      }),
    },
  );
  const text = await tokenRes.text();
  if (!tokenRes.ok) {
    if (tokenRes.headers.get("cf-mitigated") || /<html/i.test(text))
      throw new TuttiAuthError(
        `token exchange blocked by Cloudflare (HTTP ${tokenRes.status}); try from another network`,
      );
    throw new TuttiAuthError(
      `token exchange failed: HTTP ${tokenRes.status} ${text.slice(0, 300)}`,
    );
  }
  const token = JSON.parse(text) as {
    access_token: string;
    id_token?: string;
    token_type: string;
    expires_in: number;
    scope?: string;
  };
  return {
    accessToken: token.access_token,
    idToken: token.id_token,
    tokenType: token.token_type,
    expiresIn: token.expires_in,
    scope: token.scope,
  };
}

/** A login you finish in a real browser (for when Cloudflare blocks the scripted login). */
export interface BrowserLogin {
  /** Open this in a browser and log in. */
  url: string;
  /**
   * Pass the `ch.tutti://…/callback?code=…&state=…` address the browser ended on
   * (or just the code). Returns the OAuth tokens.
   */
  finish(callback: string): Promise<OAuthTokens>;
}

/**
 * Start an authorization-code + PKCE login whose interactive part (login page,
 * captcha, Cloudflare check) happens in the user's browser. The browser ends on
 * the app's `ch.tutti://` callback, which it can't open; the user copies that
 * address back and {@link BrowserLogin.finish} exchanges the code.
 */
export async function startBrowserLogin(opts: {
  config: OAuthConfig;
  fetch: RawFetch;
}): Promise<BrowserLogin> {
  const pkce = await generatePkce();
  const state = randomString(32);
  const url = buildAuthorizeUrl(
    opts.config,
    pkce.challenge,
    state,
    randomString(32),
  );
  return {
    url: url.toString(),
    finish: async (callback: string) => {
      const input = callback.trim().replace(/^["']|["']$/g, "");
      let code = input;
      if (/[?&]code=/.test(input)) {
        const params = new URLSearchParams(input.slice(input.indexOf("?") + 1));
        code = params.get("code") ?? "";
        const returned = params.get("state");
        if (returned && returned !== state)
          throw new TuttiAuthError(
            "state mismatch: that callback belongs to a different login attempt. Start again and use the new link.",
          );
      }
      if (!code)
        throw new TuttiAuthError("no authorization code in the pasted text");
      return exchangeCode(opts.config, opts.fetch, code, pkce.verifier);
    },
  };
}
