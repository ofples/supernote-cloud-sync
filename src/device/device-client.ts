import { requestUrl } from "obsidian";

export interface DeviceFileEntry {
  /** Full path beneath the device storage root, using `/` separators. */
  relativePath: string;
  name: string;
  size: number;
  /** Device-local wall-clock text, with no timezone; keep it opaque. */
  modifiedAt?: string;
  isDirectory: boolean;
}

export interface DeviceHttpResponse {
  status: number;
  text: string;
  arrayBuffer: ArrayBuffer;
  contentType?: string;
  /** Present on some transports; used to reject a redirected response. */
  url?: string;
}

export type DeviceRequest = (options: {
  url: string;
  method: "GET";
  throw: false;
}) => Promise<DeviceHttpResponse>;

export interface SupernoteDeviceClientOptions {
  /** Browse & Access origin, e.g. `http://192.168.1.20:8089`. */
  baseUrl: string;
  request?: DeviceRequest;
  requestTimeoutMs?: number;
}

interface ListingEntry {
  name?: unknown;
  date?: unknown;
  size?: unknown;
  isDirectory?: unknown;
}

interface ListingPayload {
  fileList?: unknown;
}

const DEFAULT_TIMEOUT_MS = 3_000;
const DEFAULT_TRANSFER_TIMEOUT_MS = 120_000;

const requestWithObsidian: DeviceRequest = async (options) => {
  const response = await requestUrl(options);
  const extendedResponse = response as typeof response & {
    url?: unknown;
    headers?: Record<string, string>;
  };
  const contentType = Object.entries(extendedResponse.headers ?? {}).find(
    ([name]) => name.toLowerCase() === "content-type",
  )?.[1];
  return {
    status: response.status,
    get text() {
      return response.text;
    },
    get arrayBuffer() {
      return response.arrayBuffer;
    },
    ...(typeof contentType === "string" ? { contentType } : {}),
    ...(typeof extendedResponse.url === "string"
      ? { url: extendedResponse.url }
      : {}),
  };
};

const hasControlCharacter = (value: string): boolean =>
  Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });

const safeSegment = (segment: string): boolean =>
  segment.length > 0 &&
  segment !== "." &&
  segment !== ".." &&
  !segment.includes("\\") &&
  !segment.includes("/") &&
  !hasControlCharacter(segment);

const parseDevicePath = (value: string): string[] => {
  if (
    typeof value !== "string" ||
    value.includes("\\") ||
    hasControlCharacter(value)
  ) {
    throw new Error("Device path contains unsupported characters");
  }
  const segments = value.split("/").filter(Boolean);
  if (segments.some((segment) => !safeSegment(segment))) {
    throw new Error("Device path must not contain traversal segments");
  }
  return segments;
};

const validateBaseUrl = (baseUrl: string): URL => {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error("Browse & Access URL is invalid");
  }
  if (
    url.protocol !== "http:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== "/" && url.pathname !== "")
  ) {
    throw new Error(
      "Browse & Access URL must be an HTTP origin without credentials or a path",
    );
  }
  return url;
};

const decodeListingPayload = (html: string): ListingPayload => {
  // Firmware embeds raw JSON inside a single-quoted JavaScript string, e.g.
  // `const json = '{"fileList":[]}';`. Its only JS-specific escape observed
  // in filenames is `\'`; preserve JSON backslash escapes for JSON.parse.
  const assignment = /\bconst\s+json\s*=\s*'/u.exec(html);
  if (!assignment)
    throw new Error("Browse & Access response did not contain a file listing");
  let payloadText = "";
  let cursor = assignment.index + assignment[0].length;
  let terminated = false;
  while (cursor < html.length) {
    const character = html[cursor]!;
    if (character === "\\") {
      const next = html[cursor + 1];
      if (next === undefined) break;
      if (next === "'") payloadText += "'";
      else payloadText += `\\${next}`;
      cursor += 2;
      continue;
    }
    if (character === "'") {
      terminated = true;
      break;
    }
    payloadText += character;
    cursor += 1;
  }
  if (!terminated)
    throw new Error("Browse & Access response did not contain a file listing");
  try {
    const payload: unknown = JSON.parse(payloadText);
    if (
      !payload ||
      typeof payload !== "object" ||
      !Array.isArray((payload as ListingPayload).fileList)
    ) {
      throw new Error();
    }
    return payload as ListingPayload;
  } catch {
    throw new Error("Browse & Access file listing was malformed");
  }
};

const asListingEntries = (payload: ListingPayload): ListingEntry[] => {
  if (!Array.isArray(payload.fileList)) {
    throw new Error("Browse & Access response did not include a file list");
  }
  return payload.fileList as ListingEntry[];
};

export const isBrowseAccessListing = (html: string): boolean => {
  try {
    decodeListingPayload(html);
    return true;
  } catch {
    return false;
  }
};

/** Read-only client for Supernote's Browse & Access server (HTTP port 8089). */
export class SupernoteDeviceClient {
  private readonly origin: URL;
  private readonly request: DeviceRequest;
  private readonly requestTimeoutMs: number;

  constructor(options: SupernoteDeviceClientOptions) {
    this.origin = validateBaseUrl(options.baseUrl);
    this.request = options.request ?? requestWithObsidian;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async listDirectory(path = "/"): Promise<DeviceFileEntry[]> {
    const segments = parseDevicePath(path);
    const payload = await this.getListing(segments);
    const entries = new Map<string, DeviceFileEntry>();
    for (const entry of asListingEntries(payload)) {
      if (
        !entry ||
        typeof entry.name !== "string" ||
        !safeSegment(entry.name) ||
        typeof entry.isDirectory !== "boolean"
      ) {
        continue;
      }
      const relativePath = [...segments, entry.name].join("/");
      const parsedSize =
        typeof entry.size === "number" || typeof entry.size === "string"
          ? Number(entry.size)
          : Number.NaN;
      entries.set(relativePath, {
        relativePath,
        name: entry.name,
        size:
          Number.isSafeInteger(parsedSize) && parsedSize >= 0 ? parsedSize : 0,
        ...(typeof entry.date === "string" && entry.date.length > 0
          ? { modifiedAt: entry.date }
          : {}),
        isDirectory: entry.isDirectory,
      });
    }
    return [...entries.values()];
  }

  async listFiles(
    rootPath = "/",
    include: (entry: DeviceFileEntry) => boolean = () => true,
  ): Promise<DeviceFileEntry[]> {
    const files: DeviceFileEntry[] = [];
    const walk = async (path: string): Promise<void> => {
      for (const item of await this.listDirectory(path)) {
        if (!include(item)) continue;
        if (item.isDirectory) {
          await walk(item.relativePath);
        } else {
          files.push(item);
        }
      }
    };
    await walk(rootPath);
    return files;
  }

  /** Download a file by its device-root-relative path. */
  async downloadFile(relativePath: string): Promise<Uint8Array> {
    const segments = parseDevicePath(relativePath);
    if (segments.length === 0) throw new Error("A file path is required");
    const response = await this.get(segments, DEFAULT_TRANSFER_TIMEOUT_MS);
    if (response.status < 200 || response.status >= 300) {
      throw new Error(
        `Browse & Access download failed with HTTP ${response.status}`,
      );
    }
    if (response.contentType?.toLowerCase().includes("text/html")) {
      throw new Error(
        "Browse & Access returned an HTML page instead of a file",
      );
    }
    return new Uint8Array(response.arrayBuffer);
  }

  private async getListing(
    segments: readonly string[],
  ): Promise<ListingPayload> {
    const response = await this.get(segments, this.requestTimeoutMs);
    if (response.status < 200 || response.status >= 300) {
      throw new Error(
        `Browse & Access listing failed with HTTP ${response.status}`,
      );
    }
    return decodeListingPayload(response.text);
  }

  private async get(
    segments: readonly string[],
    timeoutMs: number,
  ): Promise<DeviceHttpResponse> {
    // Encode each validated name independently. Construct from the configured
    // origin so a URI in an untrusted listing can never replace the host.
    const path = `/${segments.map((segment) => encodeURIComponent(segment)).join("/")}`;
    const url = new URL(path, this.origin);
    if (url.origin !== this.origin.origin)
      throw new Error("Device request escaped the configured origin");

    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        this.request({ url: url.href, method: "GET", throw: false }),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error("Browse & Access request timed out")),
            timeoutMs,
          );
        }),
      ]);
      if (response.url) {
        const responseUrl = new URL(response.url);
        if (responseUrl.origin !== this.origin.origin) {
          throw new Error(
            "Browse & Access redirected outside the configured device origin",
          );
        }
      }
      return response;
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  }
}
