import SparkMD5 from "spark-md5";

/**
 * Identifies bytes, never protects them. Unlike Web Crypto it also works on
 * plain-HTTP instances, where the browser hides digests.
 */
export const md5Hex = async (value: Blob | Uint8Array<ArrayBuffer>) => {
  if (value instanceof Uint8Array) {
    return SparkMD5.ArrayBuffer.hash(value.byteLength === value.buffer.byteLength ? value.buffer : value.slice().buffer);
  }
  return SparkMD5.ArrayBuffer.hash(await value.arrayBuffer());
};
