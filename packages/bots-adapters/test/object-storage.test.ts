// The object store's behaviour, on the in-memory store tests use and on a real S3 server (skipped without
// BOTS_TEST_S3_URL): both pass the same cases, so a test written against the memory store holds on S3.
import { describe } from "vitest";
import {
	memoryObjectStorage,
	objectStorageConformance,
	testS3ObjectStorage,
	testS3Url,
} from "../src/testing/object-storage.ts";

describe("the in-memory object store", () => {
	objectStorageConformance(memoryObjectStorage);
});

describe.skipIf(!testS3Url)("the S3 object store", () => {
	objectStorageConformance(testS3ObjectStorage);
});
