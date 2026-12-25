import { describe, expect, it } from 'vitest';
import { bytesToBase64 } from '../../src/lib/base64';

describe('bytesToBase64', () => {
	// Everything already encrypted was written by a byte-at-a-time encoder: sizes around the chunk
	// boundary are where a chunked one could differ.
	it.each([0, 1, 2, 3, 12, 255, 256, 0x7fff, 0x8000, 0x8001, 0x10000, 1_000_003])(
		'matches the standard encoding for %i bytes',
		(size) => {
			const bytes = Uint8Array.from({ length: size }, (_, i) => (i * 31 + (i >> 8)) & 0xff);
			expect(bytesToBase64(bytes) === Buffer.from(bytes).toString('base64')).toBe(true);
		}
	);

	it('encodes only the part of the buffer a view covers', () => {
		const view = new Uint8Array([9, 1, 2, 3, 9]).subarray(1, 4);
		expect(bytesToBase64(view)).toBe(Buffer.from([1, 2, 3]).toString('base64'));
	});
});
