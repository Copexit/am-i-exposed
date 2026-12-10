import type { ReceiveEngine } from "../engine";

type Script = { [K in keyof ReceiveEngine]?: ReceiveEngine[K] };

/** Test double: scripted methods, anything unscripted fails loudly. */
export function createFakeReceiveEngine(script: Script = {}): ReceiveEngine {
  const missing = (name: string) => () => Promise.reject(new Error(`fake receive engine: ${name} not scripted`));
  const keys: (keyof ReceiveEngine)[] = [
    "recvCreate", "recvNextRequest", "recvProcessResponse", "recvOriginal", "recvCheck", "recvContribute",
    "recvToSign", "recvFinalize", "recvCancel", "recvClassify", "recvClose", "recvResume",
  ];
  return Object.fromEntries(keys.map((k) => [k, script[k] ?? missing(k)])) as unknown as ReceiveEngine;
}
