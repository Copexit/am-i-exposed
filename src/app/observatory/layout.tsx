import { routeMetadata } from "@/app/seo-routes";

export const metadata = routeMetadata("observatory");

/** Wraps the hub and every tab route; the tab layouts set their own metadata over this. */
export default function ObservatoryLayout({ children }: { children: React.ReactNode }) {
  return children;
}
