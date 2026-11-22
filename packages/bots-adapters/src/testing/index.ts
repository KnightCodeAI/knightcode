// Tests only: an in-memory object store and the S3 server tests may use, and an in-memory computer.
export { FakeComputerProvider } from "./fake-computer.ts";
export { memoryObjectStorage, objectStorageConformance, testS3ObjectStorage, testS3Url } from "./object-storage.ts";
