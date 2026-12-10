/* tslint:disable */
/* eslint-disable */

export function pj_check(psbt: string, uri: string, opts_json: string): string;

export function pj_next_request(id: string, relay: string): string;

export function pj_parse_uri(uri: string): string;

export function pj_process_response(id: string, req_id: string, status: number, body_b64: string): string;

export function pj_resume(id: string, events_json: string): string;

export function pj_start(id: string, psbt: string, uri: string, opts_json: string): string;

export function pj_version(): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly pj_check: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
    readonly pj_next_request: (a: number, b: number, c: number, d: number) => [number, number];
    readonly pj_parse_uri: (a: number, b: number) => [number, number];
    readonly pj_process_response: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number];
    readonly pj_resume: (a: number, b: number, c: number, d: number) => [number, number];
    readonly pj_start: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number];
    readonly pj_version: () => [number, number];
    readonly rustsecp256k1_v0_10_0_context_create: (a: number) => number;
    readonly rustsecp256k1_v0_10_0_context_destroy: (a: number) => void;
    readonly rustsecp256k1_v0_10_0_default_error_callback_fn: (a: number, b: number) => void;
    readonly rustsecp256k1_v0_10_0_default_illegal_callback_fn: (a: number, b: number) => void;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
