import { pageMetadata } from "@/components/document";
import { LandingPage } from "@/components/landing-page";
import { en } from "@/content/en";

export const metadata = pageMetadata(en, "/en");

export default function Page() {
  return <LandingPage copy={en} />;
}
