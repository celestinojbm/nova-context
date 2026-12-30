/** Address the page is published at, for the links that search engines need whole. Vercel
 * gives its production domain; anywhere else set LANDING_URL when building. */
export function siteUrl(env: Record<string, string | undefined>): URL | undefined {
  const address = env.LANDING_URL || (env.VERCEL_PROJECT_PRODUCTION_URL && `https://${env.VERCEL_PROJECT_PRODUCTION_URL}`);
  return address && URL.canParse(address) ? new URL(address) : undefined;
}
