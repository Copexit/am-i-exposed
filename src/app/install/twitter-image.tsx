import { createOgImageWithIcon, OG_SIZE, OG_ICONS } from "../og-template";

export const dynamic = "force-static";
export const alt = "Install | am-i.exposed";
export const size = OG_SIZE;
export const contentType = "image/png";

export default function Image() {
  return createOgImageWithIcon(
    "Install am-i.exposed",
    "Desktop, Android, Umbrel and StartOS. Free, open source, no accounts.",
    OG_ICONS.terminal,
  );
}
