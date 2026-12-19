// The djvu-rs decoder, built for WebAssembly with SIMD. The npm package's own
// loader fetches the .wasm file next to it, which a plugin cannot do, so the
// bytes are inlined into main.js and handed to the wasm-bindgen glue.
import init, { WasmDocument } from "../node_modules/djvu-rs/simd128/djvu_rs.js";
// The package declares the .wasm module's exports; esbuild's binary loader
// gives its bytes as the default export instead.
// @ts-expect-error TS1192: see above
import wasmModuleBytes from "../node_modules/djvu-rs/simd128/djvu_rs_bg.wasm";

const wasmBytes = wasmModuleBytes as Uint8Array;

export type { WasmDocument, WasmPage } from "../node_modules/djvu-rs/simd128/djvu_rs.js";

let ready: Promise<unknown> | null = null;

export function loadDecoder(): Promise<unknown> {
	if (!ready) {
		ready = init({ module_or_path: wasmBytes });
		ready.catch(() => {
			ready = null;
		});
	}
	return ready;
}

export async function openDocument(bytes: ArrayBuffer): Promise<WasmDocument> {
	await loadDecoder();
	return WasmDocument.from_bytes(new Uint8Array(bytes));
}
