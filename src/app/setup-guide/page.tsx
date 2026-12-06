import { SetupGuideMoved } from "./SetupGuideMoved";

/** Old URL of the self-host guide: forwards to /install/, keeping deep-link anchors (#umbrel, #start9, #cors, ...). */
export default function Page() {
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: `location.replace("/install/"+location.hash)` }} />
      <SetupGuideMoved />
    </>
  );
}
