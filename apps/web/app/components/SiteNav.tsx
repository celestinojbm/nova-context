"use client";

import { usePathname } from "next/navigation";
import { sectionOf } from "../lib/sections";

const SECTIONS = [
  ["/", "Timeline"],
  ["/review", "Review"],
  ["/tasks", "Tasks"],
  ["/projects", "Projects"],
  ["/approvals", "Approvals"],
  ["/audit", "Audit"],
  ["/status", "Status"],
  ["/settings", "Settings"],
] as const;

/** The mark under the open section slides to the next one as the page changes (globals.css). */
export function SiteNav() {
  const here = sectionOf(usePathname());
  return (
    <nav className="site-nav">
      {SECTIONS.map(([href, name]) => (
        <a key={href} href={href} aria-current={href === here ? "page" : undefined}>
          {name}
          {href === here && <span className="nav-mark" aria-hidden="true" />}
        </a>
      ))}
    </nav>
  );
}
