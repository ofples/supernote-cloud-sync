import { Platform } from "obsidian";
import { isBrowseAccessListing } from "./device-client";

export interface DiscoveryProgress {
  checked: number;
  total: number;
}

export interface DiscoverSupernoteDeviceOptions {
  savedAddress?: string;
  signal?: AbortSignal;
  onProgress?: (progress: DiscoveryProgress) => void;
  /** Deterministic local-interface inventory for focused tests. */
  interfaces?: Array<{
    address: string;
    netmask: string;
    family?: string;
    internal?: boolean;
  }>;
  /** Internal transport seam for focused tests; production uses Node HTTP. */
  request?: DiscoveryRequest;
}

export type DiscoveryRequest = (
  address: string,
  signal: AbortSignal | undefined,
) => Promise<{ status: number; body: string }>;

const PORT = 8089;
const MAX_CANDIDATES = 512;
const MAX_CONCURRENCY = 24;
const REQUEST_TIMEOUT_MS = 750;
const MAX_RESPONSE_BYTES = 64 * 1024;

const isPrivateIpv4 = (address: string): boolean => {
  const parts = address.split(".").map(Number);
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  )
    return false;
  const [a, b] = parts;
  return (
    a === 10 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168)
  );
};

const isValidIpv4 = (address: string): boolean => {
  const parts = address.split(".");
  return (
    parts.length === 4 &&
    parts.every(
      (part) => /^(0|[1-9]\d{0,2})$/u.test(part) && Number(part) <= 255,
    )
  );
};

const ipv4Number = (address: string): number | null => {
  if (!isValidIpv4(address)) return null;
  return address
    .split(".")
    .map(Number)
    .reduce((value, octet) => ((value << 8) | octet) >>> 0, 0);
};

const getCandidates = (
  interfaces?: DiscoverSupernoteDeviceOptions["interfaces"],
): string[] => {
  const inventory =
    interfaces ??
    (() => {
      // Keep Node's networking module out of mobile startup and bundle execution.
      const os = require("node:os") as typeof import("node:os");
      return Object.values(os.networkInterfaces()).flatMap((entries) =>
        (entries ?? []).map((entry) => ({
          address: entry.address,
          netmask: entry.netmask,
          family: entry.family,
          internal: entry.internal,
        })),
      );
    })();
  const owned = new Set(inventory.map(({ address }) => address));
  const perInterface: string[][] = [];
  for (const entry of inventory) {
    if (
      entry.family !== "IPv4" ||
      entry.internal ||
      !isPrivateIpv4(entry.address)
    )
      continue;
    const ip = ipv4Number(entry.address);
    const suppliedMask = ipv4Number(entry.netmask);
    if (ip === null || suppliedMask === null) continue;
    let prefix = 0;
    for (let bit = 31; bit >= 0 && (suppliedMask & (1 << bit)) !== 0; bit -= 1)
      prefix += 1;
    // Clamp broad virtual-interface ranges to a /24, while honoring narrower
    // real subnets so the candidate set never spills beyond the local network.
    const boundedPrefix = Math.max(prefix, 24);
    const mask =
      boundedPrefix === 0 ? 0 : (0xffffffff << (32 - boundedPrefix)) >>> 0;
    const network = (ip & mask) >>> 0;
    const broadcast = (network | (~mask >>> 0)) >>> 0;
    const subnet: string[] = [];
    for (
      let host = network + 1;
      host < broadcast && subnet.length < 254;
      host += 1
    ) {
      const address = [
        host >>> 24,
        (host >>> 16) & 255,
        (host >>> 8) & 255,
        host & 255,
      ].join(".");
      if (isPrivateIpv4(address) && !owned.has(address)) subnet.push(address);
    }
    if (subnet.length) perInterface.push(subnet);
  }
  const interleaved: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; interleaved.length < MAX_CANDIDATES; index += 1) {
    let added = false;
    for (const subnet of perInterface) {
      const address = subnet[index];
      if (address !== undefined) {
        added = true;
        if (!seen.has(address)) {
          seen.add(address);
          interleaved.push(address);
          if (interleaved.length >= MAX_CANDIDATES) break;
        }
      }
    }
    if (!added) break;
  }
  return interleaved;
};

const requestNodeHttp: DiscoveryRequest = (address, signal) => {
  // Loaded only after the desktop check so mobile never evaluates Node builtins.
  const http = require("node:http") as typeof import("node:http");
  if (signal?.aborted) return Promise.reject(new Error("Discovery cancelled"));
  return new Promise((resolve, reject) => {
    const request = http.get(
      {
        hostname: address,
        port: PORT,
        path: "/",
        method: "GET",
        headers: { Connection: "close" },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer | string) => {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += bytes.byteLength;
          if (size > MAX_RESPONSE_BYTES) {
            request.destroy(
              new Error("Browse & Access response exceeded the size limit"),
            );
            return;
          }
          chunks.push(bytes);
        });
        response.on("end", () => {
          clearTimeout(timeout);
          signal?.removeEventListener("abort", onAbort);
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        response.on("error", reject);
      },
    );
    const onAbort = (): void => {
      request.destroy(new Error("Discovery cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const timeout = setTimeout(
      () => request.destroy(new Error("Browse & Access request timed out")),
      REQUEST_TIMEOUT_MS,
    );
    request.on("error", (error) => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
      reject(error);
    });
  });
};

const probe = async (
  address: string,
  signal?: AbortSignal,
  request: DiscoveryRequest = requestNodeHttp,
): Promise<boolean> => {
  if (signal?.aborted) return false;
  try {
    const response = await request(address, signal);
    return (
      response.status >= 200 &&
      response.status < 300 &&
      isBrowseAccessListing(response.body)
    );
  } catch {
    return false;
  }
};

/** Find a Supernote Browse & Access server on the connected private IPv4 LAN. */
export async function discoverSupernoteDevice(
  options: DiscoverSupernoteDeviceOptions = {},
): Promise<string | null> {
  if (!Platform.isDesktopApp || options.signal?.aborted) return null;
  const candidates = getCandidates(options.interfaces);
  const savedAddress = normalizeSavedAddress(options.savedAddress);
  if (
    savedAddress &&
    isValidIpv4(savedAddress) &&
    isPrivateIpv4(savedAddress) &&
    candidates.includes(savedAddress)
  ) {
    candidates.splice(candidates.indexOf(savedAddress), 1);
    const total = candidates.length + 1;
    options.onProgress?.({ checked: 0, total });
    const savedMatches = await probe(
      savedAddress,
      options.signal,
      options.request,
    );
    if (options.signal?.aborted) return null;
    options.onProgress?.({ checked: 1, total });
    if (savedMatches) return savedAddress;
    return discoverCandidates(candidates, options, total, 1);
  }
  return discoverCandidates(candidates, options, candidates.length, 0);
}

const discoverCandidates = async (
  candidates: string[],
  options: DiscoverSupernoteDeviceOptions,
  total: number,
  initialChecked: number,
): Promise<string | null> => {
  const controller = new AbortController();
  const abortFromCaller = (): void => controller.abort();
  options.signal?.addEventListener("abort", abortFromCaller, { once: true });
  if (options.signal?.aborted) controller.abort();
  const checkedOffset = initialChecked;
  let checked = checkedOffset;
  if (initialChecked === 0) options.onProgress?.({ checked, total });
  let cursor = 0;
  let found: string | null = null;
  const worker = async (): Promise<void> => {
    while (!found && !controller.signal.aborted) {
      const index = cursor++;
      if (index >= candidates.length) return;
      const address = candidates[index]!;
      const match = await probe(address, controller.signal, options.request);
      if (found || controller.signal.aborted) return;
      checked += 1;
      options.onProgress?.({ checked, total });
      if (match) {
        found = address;
        controller.abort();
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(MAX_CONCURRENCY, candidates.length) }, () =>
      worker(),
    ),
  );
  options.signal?.removeEventListener("abort", abortFromCaller);
  return options.signal?.aborted ? null : found;
};

const normalizeSavedAddress = (value?: string): string | undefined => {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (isValidIpv4(trimmed)) return trimmed;
  try {
    const url = new URL(trimmed);
    if (
      url.protocol === "http:" &&
      !url.username &&
      !url.password &&
      url.port === String(PORT) &&
      (url.pathname === "/" || url.pathname === "") &&
      !url.search &&
      !url.hash &&
      isValidIpv4(url.hostname)
    )
      return url.hostname;
  } catch {
    return undefined;
  }
  return undefined;
};
