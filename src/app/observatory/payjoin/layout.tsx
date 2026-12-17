import { RouteJsonLd } from "@/components/BreadcrumbJsonLd";
import { routeMetadata } from "@/app/seo-routes";

export const metadata = routeMetadata("payjoin");

export default function PayjoinLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <RouteJsonLd route="payjoin" />
      {children}
    </>
  );
}
