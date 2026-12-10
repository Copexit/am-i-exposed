/**
 * The engine's error, in a module of its own: the runner (loaded at start-up by the
 * sessions provider) needs the class, and importing it from engine.ts would load the
 * engine facade for every visitor.
 */
export class PayjoinEngineError extends Error {
  constructor(readonly kind: string, message: string) {
    super(message);
    this.name = "PayjoinEngineError";
  }
}
