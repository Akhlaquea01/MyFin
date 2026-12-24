import { readFileSync } from 'node:fs';
import Dexie from 'dexie';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../src/data/dexie/db';
import { resetBlindIndexSaltCache } from '../../src/data/dexie/blindIndexSalt';
import { runBlindIndexMaintenance } from '../../src/data/dexie/blindIndexMaintenance';
import { MerchantAliasRepository } from '../../src/data/dexie/merchantRepository';
import { TagRepository } from '../../src/data/dexie/tagRepository';
import { UserProfileRepository } from '../../src/data/dexie/userProfileRepository';
import { deriveEncryptionKey, verifyPin } from '../../src/data/crypto/cryptoService';
import {
	loadSealingPrivateKey,
	openSealedItem,
	type SealedCaptureItem
} from '../../src/data/crypto/sealedBox';
import {
	collectPayload,
	deriveDataKeyForPayload,
	restoreBackup,
	validateAndDecryptBackup,
	type BackupFile,
	type BackupPayload
} from '../../src/data/io/backupService';
import { changePin } from '../../src/data/io/changePinService';
import { ingestCapturedMessages, type IngestMessage } from '../../src/data/io/captureIngestService';

interface InstalledData {
	pin: string;
	dexieVersion: number;
	schema: Record<string, string>;
	rows: Record<string, object[]>;
	/** A bank message that was already filed when the data was saved. */
	capturedMessage: IngestMessage;
	/** A message still sealed in the phone's queue, and what it says. */
	sealedItem: SealedCaptureItem;
	queuedMessage: unknown;
	/** Every entity in plaintext, as the app that wrote the data read it. */
	expected: BackupPayload['exportedEntities'];
	backup: BackupFile;
}

const data = JSON.parse(
	readFileSync(new URL('../fixtures/installedData.json', import.meta.url), 'utf-8')
) as InstalledData;

/** Rebuilds the database as the older app left it, so opening it runs any newer upgrade. */
async function installOldDatabase() {
	const old = new Dexie('myfin');
	old.version(data.dexieVersion).stores(data.schema);
	await old.open();
	for (const [table, rows] of Object.entries(data.rows)) await old.table(table).bulkAdd(rows);
	old.close();
}

async function unlock(pin: string): Promise<CryptoKey> {
	const profile = (await UserProfileRepository.get())!;
	expect(await verifyPin(pin, profile.pinSalt, profile.pinVerifierHash)).toBe(true);
	const key = await deriveEncryptionKey(pin, profile.encryptionSalt);
	await runBlindIndexMaintenance(key);
	return key;
}

/** Restoring and re-encrypting do not promise an order. */
function byId(entities: BackupPayload['exportedEntities']) {
	return Object.fromEntries(
		Object.entries(entities).map(([name, value]) => [
			name,
			Array.isArray(value) ? [...value].sort((a, b) => a.id.localeCompare(b.id)) : value
		])
	);
}

async function expectLookupsToWork(key: CryptoKey) {
	const { merchantAliases, tags, accounts } = data.expected;
	for (const alias of merchantAliases) {
		const found = await MerchantAliasRepository.findByAliasText(key, alias.aliasText);
		expect(found?.id).toBe(alias.id);
	}
	for (const tag of tags) expect((await TagRepository.getOrCreate(key, tag.name)).id).toBe(tag.id);

	const again = await ingestCapturedMessages(key, [data.capturedMessage], {
		defaultAccountId: accounts[0].id
	});
	expect(again).toMatchObject({ created: 0, alreadyProcessed: 1 });
}

async function expectQueuedMessageToOpen(key: CryptoKey) {
	const profile = (await UserProfileRepository.get())!;
	const sealing = profile.capture!.sealing!;
	expect(sealing.keyId).toBe(data.sealedItem.kid);
	const privateKey = await loadSealingPrivateKey(key, sealing.wrappedPrivateKey);
	expect(await openSealedItem(privateKey, data.sealedItem)).toEqual(data.queuedMessage);
}

// A failure here means an update would lose or misread data already on a phone. Fix the code or add a
// migration; do not regenerate the fixture.
describe('data written by an already released version', () => {
	beforeEach(async () => {
		db.close();
		await Dexie.delete('myfin');
		resetBlindIndexSaltCache();
	});

	it('covers every table that holds user data', () => {
		const notInFixture = ['backupRecords', 'autoBackupSettings', 'importMappings'];
		const empty = Object.keys(data.rows).filter((table) => data.rows[table].length === 0);
		expect(empty.sort()).toEqual(notInFixture.sort());
	});

	it('opens in place with the same PIN and reads back unchanged', async () => {
		await installOldDatabase();
		await db.open();
		const key = await unlock(data.pin);

		expect(byId((await collectPayload(key)).exportedEntities)).toEqual(byId(data.expected));
		await expectLookupsToWork(key);
		await expectQueuedMessageToOpen(key);
	});

	it('restores an old backup file onto an empty install', async () => {
		await db.open();
		const { payload } = await validateAndDecryptBackup(data.backup, data.pin);
		await restoreBackup(await deriveDataKeyForPayload(payload, data.pin, ''), payload);
		const key = await unlock(data.pin);

		expect(byId((await collectPayload(key)).exportedEntities)).toEqual(byId(data.expected));
		await expectLookupsToWork(key);
		await expectQueuedMessageToOpen(key);
	});

	it('still works after the PIN is changed', async () => {
		await installOldDatabase();
		await db.open();
		const newPin = '739204';
		await changePin(await unlock(data.pin), data.pin, newPin);
		resetBlindIndexSaltCache();
		const key = await unlock(newPin);

		const { userProfile: _new, ...entities } = (await collectPayload(key)).exportedEntities;
		const { userProfile: _old, ...expected } = data.expected;
		expect(byId(entities as typeof data.expected)).toEqual(byId(expected as typeof data.expected));
		await expectLookupsToWork(key);
		await expectQueuedMessageToOpen(key);
	});
});
