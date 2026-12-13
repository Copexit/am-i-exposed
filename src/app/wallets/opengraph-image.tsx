import { createOgImageWithIcon, OG_SIZE, OG_ICONS } from "../og-template";

export const dynamic = "force-static";
export const alt = "Wallets | am-i.exposed";
export const size = OG_SIZE;
export const contentType = "image/png";

export default function Image() {
  return createOgImageWithIcon(
    "Watch-only wallet",
    "Balance, coins, privacy grade, Payjoin. Keys stay on your device.",
    OG_ICONS.shield,
  );
}
