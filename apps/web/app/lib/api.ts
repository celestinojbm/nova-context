import { onboardingApiUrlHint } from "@nova/schema";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";

/**
 * Server-side API client (M5). The browser never talks to the API directly:
 * it holds one HttpOnly cookie on the web app's origin, and every page /
 * server action forwards that opaque session token to the API as a Bearer
 * header. Client JS cannot read the token, and the API accepts no cookies —
 * so there is no ambient credential for cross-site requests to ride on.
 */

export const API_URL = process.env.NOVA_API_URL ?? "http://localhost:3001";
/**
 * La URL de la API que el usuario debe poner en la extensión, para enseñarla
 * en los primeros pasos. Opcional y aparte de `NOVA_API_URL`, que es por donde
 * ESTE servidor llega a la API y puede ser una dirección interna. Sin ella (o
 * si no es un origen http(s) limpio) la web no enseña ninguna.
 */
export const PUBLIC_API_URL = onboardingApiUrlHint(process.env.NOVA_PUBLIC_API_URL);
export const SESSION_COOKIE = "nova_session";

export async function sessionToken(): Promise<string | null> {
  const store = await cookies();
  return store.get(SESSION_COOKIE)?.value ?? null;
}

export async function authHeaders(): Promise<Record<string, string>> {
  const token = await sessionToken();
  return token ? { authorization: `Bearer ${token}` } : {};
}

/** Expired/revoked sessions land here from any page fetch. */
function handleUnauthorized(): never {
  redirect("/login?error=expired");
}

export async function apiGet<T>(
  path: string,
): Promise<{ ok: true; data: T } | { ok: false; message: string }> {
  try {
    const res = await fetch(`${API_URL}${path}`, {
      cache: "no-store",
      headers: await authHeaders(),
    });
    if (res.status === 401) handleUnauthorized();
    if (!res.ok) return { ok: false, message: `API responded ${res.status}` };
    return { ok: true, data: (await res.json()) as T };
  } catch (err) {
    rethrowNextControlFlow(err);
    return {
      ok: false,
      message: `Could not reach the Nova API at ${API_URL}. Is services/api running?`,
    };
  }
}

export async function apiPost<T>(
  path: string,
  body: unknown,
): Promise<{ ok: true; data: T } | { ok: false; message: string }> {
  try {
    const res = await fetch(`${API_URL}${path}`, {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": "application/json", ...(await authHeaders()) },
      body: JSON.stringify(body),
    });
    if (res.status === 401) handleUnauthorized();
    if (!res.ok) return { ok: false, message: `API responded ${res.status}` };
    return { ok: true, data: (await res.json()) as T };
  } catch (err) {
    rethrowNextControlFlow(err);
    return {
      ok: false,
      message: `Could not reach the Nova API at ${API_URL}. Is services/api running?`,
    };
  }
}

/**
 * One change asked for from a page: every button goes through here. If the API
 * refuses it or cannot be reached, the user goes back to the view they were on
 * with the reason (ActionFailure): a button that does nothing and says nothing
 * reads as done.
 */
export async function apiSend(
  method: "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Promise<void> {
  const res = await fetch(`${API_URL}${path}`, {
    method,
    cache: "no-store",
    headers: {
      // Fastify answers 400 to a JSON request with nothing in it.
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(await authHeaders()),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }).catch(() => null);
  if (res?.status === 401) handleUnauthorized();
  if (res?.ok) return;
  const from = (await headers()).get("referer");
  const back = new URL(from && URL.canParse(from) ? from : "/", "http://nova.invalid");
  back.searchParams.set("failed", String(res?.status ?? 0));
  // One slash: "//host" would leave the site.
  redirect(back.pathname.replace(/^\/+/, "/") + back.search);
}

/** redirect() works by throwing; our catch-all must not swallow it. */
function rethrowNextControlFlow(err: unknown): void {
  if (
    err instanceof Error &&
    "digest" in err &&
    typeof (err as { digest?: unknown }).digest === "string" &&
    (err as { digest: string }).digest.startsWith("NEXT_")
  ) {
    throw err;
  }
}
