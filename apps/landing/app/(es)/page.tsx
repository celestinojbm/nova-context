import { pageMetadata } from "@/components/document";
import { LandingPage } from "@/components/landing-page";
import { es } from "@/content/es";

export const metadata = pageMetadata(es, "/");

export default function Page() {
  return <LandingPage copy={es} />;
}
