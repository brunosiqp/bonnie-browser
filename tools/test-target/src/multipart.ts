export interface MultipartPart {
  name: string;
  filename?: string;
  contentType?: string;
  data: Buffer;
}

/** Extracts the boundary from a multipart/form-data Content-Type header. */
export function getBoundary(contentType: string | undefined): string | undefined {
  if (!contentType || !/^multipart\/form-data/i.test(contentType)) return undefined;
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  return match?.[1] ?? match?.[2];
}

function headerParam(header: string, key: string): string | undefined {
  const match = new RegExp(`(?:^|;)\\s*${key}="((?:[^"\\\\]|\\\\.)*)"`, "i").exec(header);
  if (match?.[1] !== undefined) return match[1].replace(/\\(.)/g, "$1");
  const bare = new RegExp(`(?:^|;)\\s*${key}=([^;\\s]+)`, "i").exec(header);
  return bare?.[1];
}

/** Minimal multipart/form-data parser, sufficient for browser form uploads. */
export function parseMultipart(body: Buffer, boundary: string): MultipartPart[] {
  const delimiter = Buffer.from(`--${boundary}`);
  const parts: MultipartPart[] = [];
  let position = body.indexOf(delimiter);
  while (position >= 0) {
    let start = position + delimiter.length;
    // Closing delimiter is "--boundary--".
    if (body[start] === 0x2d && body[start + 1] === 0x2d) break;
    if (body[start] === 0x0d && body[start + 1] === 0x0a) start += 2;
    const next = body.indexOf(delimiter, start);
    if (next < 0) break;
    // Strip the CRLF that precedes the next delimiter.
    const end = next >= 2 && body[next - 2] === 0x0d && body[next - 1] === 0x0a ? next - 2 : next;
    const section = body.subarray(start, end);
    const headerEnd = section.indexOf("\r\n\r\n");
    if (headerEnd >= 0) {
      const headers = new Map<string, string>();
      for (const line of section.subarray(0, headerEnd).toString("utf8").split("\r\n")) {
        const colon = line.indexOf(":");
        if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
      }
      const disposition = headers.get("content-disposition") ?? "";
      const name = headerParam(disposition, "name");
      if (name !== undefined) {
        const part: MultipartPart = { name, data: Buffer.from(section.subarray(headerEnd + 4)) };
        const filename = headerParam(disposition, "filename");
        if (filename !== undefined) part.filename = filename;
        const contentType = headers.get("content-type");
        if (contentType !== undefined) part.contentType = contentType;
        parts.push(part);
      }
    }
    position = next;
  }
  return parts;
}
