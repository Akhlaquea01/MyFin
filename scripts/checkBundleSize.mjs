// Fails when the built app outgrows its size limits. Run after `npm run build`.
import { readFileSync, readdirSync, statSync } from 'node:fs';

const KB = 1000;
// The entry script is parsed before the lock screen can show, so growth here is felt on every start.
const MAX_ENTRY_BYTES = 750 * KB;
// Workbox's default precache limit; a bigger file would need its own exception to work offline.
const MAX_FILE_BYTES = 2 * 1024 * 1024;

const assets = 'dist/assets';
const html = readFileSync('dist/index.html', 'utf-8');
const entry = html.match(/src="\/assets\/(index-[^"]+\.js)"/)?.[1];
if (!entry) throw new Error('No entry script found in dist/index.html.');

const problems = [];
const entryBytes = statSync(`${assets}/${entry}`).size;
if (entryBytes > MAX_ENTRY_BYTES) {
	problems.push(`${entry} is ${entryBytes} bytes; the entry limit is ${MAX_ENTRY_BYTES}.`);
}
for (const name of readdirSync(assets)) {
	const { size } = statSync(`${assets}/${name}`);
	if (size > MAX_FILE_BYTES)
		problems.push(`${name} is ${size} bytes; the limit is ${MAX_FILE_BYTES}.`);
}

console.log(`Entry script: ${Math.round(entryBytes / KB)} KB of ${MAX_ENTRY_BYTES / KB} KB.`);
if (problems.length > 0) {
	console.error(problems.join('\n'));
	process.exit(1);
}
