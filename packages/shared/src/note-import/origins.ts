import SparkMD5 from "spark-md5";

export const IMPORT_ORIGIN_LOOKUP_LIMIT = 50;
export const IMPORT_ORIGIN_RECORD_LIMIT = 25;
export const IMPORT_ORIGIN_KEY_PATTERN = /^[a-f0-9]{32}$/;

/**
 * The same file with the same content has the same key in every import, so a
 * later import can leave it out. An edited file gets a new key and is imported
 * as a new note. MD5 only identifies files here; it also works on plain-HTTP
 * instances, where the browser hides Web Crypto digests.
 */
export const importOriginKey = (identity: string, content: string) => SparkMD5.hash(`${identity}\0${content}`);
