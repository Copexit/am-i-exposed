import { RouteJsonLd } from "@/components/BreadcrumbJsonLd";
import { ObservatoryPage } from "@/components/observatory/ObservatoryPage";

export default function Page() {
  return (
    <>
      <RouteJsonLd route="observatory" />
      <ObservatoryPage />
    </>
  );
}
