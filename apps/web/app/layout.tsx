import type { Metadata } from "next";
import { Suspense, type ReactNode } from "react";
import type { MeResponse } from "@nova/schema";
import { ActionFailure } from "./components/ActionFailure";
import { Settle } from "./components/Settle";
import { SiteNav } from "./components/SiteNav";
import { SubmitButton } from "./components/SubmitButton";
import { API_URL, sessionToken } from "./lib/api";
import { logoutAction } from "./lib/auth-actions";
import { PAGE_TURN } from "./lib/page-turn";
import "./globals.css";

export const metadata: Metadata = {
  title: "Nova Context — Timeline",
  description: "Your captured context moments.",
};

/** Best-effort: header user chip only. Never redirects (the layout also
 * wraps /login); pages handle expired sessions themselves. */
async function currentUser(): Promise<MeResponse["user"] | null> {
  const token = await sessionToken();
  if (!token) return null;
  try {
    const res = await fetch(`${API_URL}/v1/auth/me`, {
      cache: "no-store",
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) return null;
    return ((await res.json()) as MeResponse).user;
  } catch {
    return null;
  }
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  const user = await currentUser();
  return (
    <html lang="en">
      <body>
        <script dangerouslySetInnerHTML={{ __html: PAGE_TURN }} />
        <header className="site-header">
          <strong>Nova Context</strong>
          {user ? (
            <>
              <SiteNav />
              <div className="session-chip">
                <span className="muted">{user.display_name ?? user.email}</span>
                <form action={logoutAction}>
                  <SubmitButton>Sign out</SubmitButton>
                </form>
              </div>
            </>
          ) : (
            <span className="muted">private alpha</span>
          )}
        </header>
        <Settle>
          <Suspense>
            <ActionFailure />
          </Suspense>
          {children}
        </Settle>
      </body>
    </html>
  );
}
