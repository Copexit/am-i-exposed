import type { PayjoinEngine } from "../engine";

type Script = { [K in keyof PayjoinEngine]?: PayjoinEngine[K] };

/** Test double: scripted methods, anything unscripted fails loudly. */
export function createFakeEngine(script: Script = {}): PayjoinEngine {
  const missing = (name: string) => () => Promise.reject(new Error(`fake engine: ${name} not scripted`));
  return {
    parseUri: script.parseUri ?? missing("parseUri"),
    check: script.check ?? missing("check"),
    start: script.start ?? missing("start"),
    nextRequest: script.nextRequest ?? missing("nextRequest"),
    processResponse: script.processResponse ?? missing("processResponse"),
    resume: script.resume ?? missing("resume"),
    version: script.version ?? (async () => "fake"),
  };
}
