import { describe, expect, it, vi } from "vitest";
import { requestUrl } from "obsidian";
import {
  SupernoteDeviceClient,
  type DeviceHttpResponse,
} from "../src/device/device-client";

vi.mock("obsidian", () => ({ requestUrl: vi.fn() }));

const response = (
  value: unknown,
  status = 200,
  url?: string,
): DeviceHttpResponse => {
  const text = `const json = '${JSON.stringify(value).replace(/'/gu, "\\'")}';`;
  return {
    status,
    text,
    arrayBuffer: new Uint8Array([1, 2, 3]).buffer,
    ...(url ? { url } : {}),
  };
};

describe("SupernoteDeviceClient", () => {
  it("lists only the open folder and returns child directories for navigation", async () => {
    const request = vi.fn(async () =>
      response({
        fileList: [
          { name: "Daily", isDirectory: true },
          { name: "Latest.note", isDirectory: false, size: 42 },
        ],
      }),
    );
    const client = new SupernoteDeviceClient({
      baseUrl: "http://192.168.1.50:8089",
      request,
    });

    await expect(client.listDirectory("/Note")).resolves.toMatchObject([
      { relativePath: "Note/Daily", name: "Daily", isDirectory: true },
      { relativePath: "Note/Latest.note", name: "Latest.note", size: 42 },
    ]);
    expect(request).toHaveBeenCalledExactlyOnceWith({
      url: "http://192.168.1.50:8089/Note",
      method: "GET",
      throw: false,
    });
  });

  it("reads downloaded notebooks as binary without decoding their text", async () => {
    const readText = vi.fn(() => {
      throw new Error("Attempted to decode a notebook as text");
    });
    vi.mocked(requestUrl).mockResolvedValueOnce({
      status: 200,
      headers: { "content-type": "application/octet-stream" },
      get text() {
        return readText();
      },
      json: null,
      arrayBuffer: new Uint8Array([1, 2, 3]).buffer,
    });
    const client = new SupernoteDeviceClient({
      baseUrl: "http://127.0.0.1:8089",
    });

    await expect(client.downloadFile("Note/Blank.note")).resolves.toEqual(
      new Uint8Array([1, 2, 3]),
    );
    expect(readText).not.toHaveBeenCalled();
  });

  it("parses the firmware's raw JSON string assignment and escaped apostrophes", async () => {
    const request = vi.fn(async () => ({
      status: 200,
      text: `<html><script>const json = '{"deviceName":"MyNote","fileList":[{"name":"Tom\\'s note.note","uri":"Note/Tom%27s%20note.note","date":"2026-01-03 12:00","size":"4096","isDirectory":false}]}';</script></html>`,
      arrayBuffer: new ArrayBuffer(0),
    }));
    const client = new SupernoteDeviceClient({
      baseUrl: "http://192.168.1.50:8089",
      request,
    });

    await expect(client.listFiles("/Note")).resolves.toEqual([
      {
        relativePath: "Note/Tom's note.note",
        name: "Tom's note.note",
        size: 4096,
        modifiedAt: "2026-01-03 12:00",
        isDirectory: false,
      },
    ]);
  });

  it("lists recursively with paths rooted at the device even for a subfolder scan", async () => {
    const request = vi.fn(async ({ url }: { url: string }) => {
      const path = new URL(url).pathname;
      if (path === "/Note/Work") {
        return response({
          fileList: [
            {
              name: "A + B.note",
              isDirectory: false,
              size: 42,
              date: "2026-07-25 10:33:04",
            },
            { name: "Archive #1", isDirectory: true },
            { name: "../outside.note", isDirectory: false, size: 9 },
            { name: "unknown", isDirectory: "yes" },
          ],
        });
      }
      if (
        path === "/Note/Work/Archive%20%231" ||
        path === "/Note/Work/Archive #1"
      ) {
        return response({
          fileList: [
            { name: "100%?.note", isDirectory: false, size: 0, date: "" },
          ],
        });
      }
      throw new Error(`Unexpected path ${path}`);
    });
    const client = new SupernoteDeviceClient({
      baseUrl: "http://192.168.1.50:8089",
      request,
    });

    await expect(client.listFiles("/Note/Work")).resolves.toEqual([
      {
        relativePath: "Note/Work/A + B.note",
        name: "A + B.note",
        size: 42,
        modifiedAt: "2026-07-25 10:33:04",
        isDirectory: false,
      },
      {
        relativePath: "Note/Work/Archive #1/100%?.note",
        name: "100%?.note",
        size: 0,
        isDirectory: false,
      },
    ]);
    expect(
      request.mock.calls.map(([arg]) => new URL(arg.url).pathname),
    ).toEqual(["/Note/Work", "/Note/Work/Archive%20%231"]);
  });

  it("downloads a device-root-relative path while percent-encoding each segment", async () => {
    const request = vi.fn(async () => ({
      status: 200,
      text: "",
      arrayBuffer: new Uint8Array([7, 8]).buffer,
    }));
    const client = new SupernoteDeviceClient({
      baseUrl: "http://supernote.local:8089",
      request,
    });

    await expect(client.downloadFile("Document/A + #?.note")).resolves.toEqual(
      new Uint8Array([7, 8]),
    );
    expect(request).toHaveBeenCalledWith({
      url: "http://supernote.local:8089/Document/A%20%2B%20%23%3F.note",
      method: "GET",
      throw: false,
    });
  });

  it.each([
    "../secrets",
    "/Note/../Document",
    "Note\\Document",
    "Note/\u0000bad",
  ])("rejects unsafe device paths: %s", async (path) => {
    const request = vi.fn();
    const client = new SupernoteDeviceClient({
      baseUrl: "http://192.168.1.50:8089",
      request,
    });
    await expect(client.downloadFile(path)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects redirects outside the configured device origin when the transport exposes the final URL", async () => {
    const request = vi.fn(async () => ({
      status: 200,
      text: "",
      arrayBuffer: new ArrayBuffer(0),
      url: "http://attacker.example/capture",
    }));
    const client = new SupernoteDeviceClient({
      baseUrl: "http://192.168.1.50:8089",
      request,
    });

    await expect(client.downloadFile("Note/a.note")).rejects.toThrow(
      /redirected outside/u,
    );
  });

  it("rejects an HTML response when a stale file path resolves to a page", async () => {
    const client = new SupernoteDeviceClient({
      baseUrl: "http://192.168.1.50:8089",
      request: async () => ({
        status: 200,
        text: "<html>directory listing</html>",
        arrayBuffer: new TextEncoder().encode("<html>").buffer,
        contentType: "text/html; charset=utf-8",
      }),
    });

    await expect(client.downloadFile("Note/stale.note")).rejects.toThrow(
      /HTML page instead of a file/u,
    );
  });

  it("requires a plain HTTP origin and reports unsuccessful responses", async () => {
    expect(
      () => new SupernoteDeviceClient({ baseUrl: "https://192.168.1.50:8089" }),
    ).toThrow();
    expect(
      () =>
        new SupernoteDeviceClient({
          baseUrl: "http://user:pass@192.168.1.50:8089",
        }),
    ).toThrow();
    const client = new SupernoteDeviceClient({
      baseUrl: "http://192.168.1.50:8089",
      request: async () => ({
        status: 404,
        text: "",
        arrayBuffer: new ArrayBuffer(0),
      }),
    });
    await expect(client.downloadFile("Note/missing.note")).rejects.toThrow(
      /HTTP 404/u,
    );
  });
});
