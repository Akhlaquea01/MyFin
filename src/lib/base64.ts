const CHUNK_BYTES = 0x8000;

/** Standard base64. Chunked: one call takes too many arguments, and one byte at a time is ~4x slower. */
export function bytesToBase64(bytes: Uint8Array): string {
	let binary = '';
	for (let i = 0; i < bytes.length; i += CHUNK_BYTES) {
		// Not a spread, which copies every byte onto the stack through an iterator.
		binary += Reflect.apply(String.fromCharCode, null, bytes.subarray(i, i + CHUNK_BYTES));
	}
	return btoa(binary);
}
