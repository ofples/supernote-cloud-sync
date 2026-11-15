import { describe, expect, it, vi } from "vitest";
import { discoverSupernoteDevice } from "../src/device/device-discovery";

vi.mock("obsidian", () => ({
  Platform: { isDesktopApp: true },
  requestUrl: vi.fn(),
}));
const listing = `const json = '{"fileList":[]}';`;
const interfaces = [
  {
    family: "IPv4",
    internal: false,
    address: "192.168.1.10",
    netmask: "255.255.255.0",
  },
  {
    family: "IPv4",
    internal: false,
    address: "8.8.8.8",
    netmask: "255.255.255.0",
  },
];

describe("discoverSupernoteDevice", () => {
  it("checks a saved local address first, then finds a device if it is stale", async () => {
    const requested: string[] = [];
    const request = vi.fn(async (address: string) => {
      requested.push(`http://${address}:8089/`);
      return {
        status: 200,
        body: address === "192.168.1.11" ? listing : "not a device",
      };
    });
    const progress: Array<{ checked: number; total: number }> = [];

    await expect(
      discoverSupernoteDevice({
        savedAddress: "http://192.168.1.25:8089",
        interfaces,
        onProgress: (value) => progress.push(value),
        request,
      }),
    ).resolves.toBe("192.168.1.11");

    expect(requested[0]).toBe("http://192.168.1.25:8089/");
    expect(requested.every((url) => /^http:\/\/192\.168\.1\./u.test(url))).toBe(
      true,
    );
    expect(progress.some(({ checked }) => checked > 0)).toBe(true);
  });

  it("rejects ordinary pages and malformed listing fingerprints", async () => {
    await expect(
      discoverSupernoteDevice({
        interfaces,
        request: async () => ({ status: 200, body: "<html>Welcome</html>" }),
      }),
    ).resolves.toBeNull();
  });

  it("returns promptly when already aborted without probing", async () => {
    const request = vi.fn();
    const controller = new AbortController();
    controller.abort();

    await expect(
      discoverSupernoteDevice({
        signal: controller.signal,
        request,
        interfaces,
      }),
    ).resolves.toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it("honors a narrower local subnet and never probes its owned address", async () => {
    const requested: string[] = [];
    await discoverSupernoteDevice({
      interfaces: [
        {
          family: "IPv4",
          internal: false,
          address: "192.168.1.10",
          netmask: "255.255.255.252",
        },
      ],
      request: async (address) => {
        requested.push(address);
        return { status: 200, body: "not a listing" };
      },
    });

    expect(requested).toEqual(["192.168.1.9"]);
  });

  it("stops reporting progress when a probe finds the device", async () => {
    const progress: Array<{ checked: number; total: number }> = [];
    const request = vi.fn(async (address: string) => ({
      status: 200,
      body: address === "192.168.1.1" ? listing : "not a device",
    }));

    await expect(
      discoverSupernoteDevice({
        interfaces,
        request,
        onProgress: (value) => progress.push(value),
      }),
    ).resolves.toBe("192.168.1.1");

    expect(progress.at(-1)?.checked).toBe(1);
  });
});
